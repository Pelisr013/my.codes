import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import axios from 'axios';
import {
  ChevronDown,
  ChevronRight,
  Search,
  ChevronsDownUp,
  ChevronsUpDown,
  MessageSquare,
  Info,
  Check,
  Pencil,
} from 'lucide-react';
import {
  type CatalogoItem,
  type DashboardPayload,
  type RegistroMatriz,
  calcularConsolidadoMensal,
  calcularResumoAnual,
  calcularResumoAnualSubtitulo,
  calcularYoY,
  converterInputParaBanco,
  formatarParaEdicao,
  formatarValor,
  verificarJanelaEdicaoRN01,
} from './types/matriz';
import { ModalComentarios, type AlvoComentario } from './components/ModalComentarios';
import {
  ModalInformacoes,
  type AlvoInformacoes,
  type PerfilAcesso,
  type SerieGraficoLinha,
} from './components/ModalInformacoes';

const API_BASE = 'http://127.0.0.1:8000/api/v1';
const MESES_LABELS = ['JAN', 'FEV', 'MAR', 'ABR', 'MAI', 'JUN', 'JUL', 'AGO', 'SET', 'OUT', 'NOV', 'DEZ'];

// Janela automática dos últimos 3 anos baseada no ano vigente
const ANO_VIGENTE = new Date().getFullYear();
const ANOS_VISIVEIS = [ANO_VIGENTE - 2, ANO_VIGENTE - 1, ANO_VIGENTE];

// Indicadores que já possuem query ativa no BigQuery (Onda 1)
const SLUGS_AUTOMATIZADOS = new Set([
  'PORTARIA_INDUSTRIAL_TOTAL_VEICULOS',
  'OPERACOES_PORTARIAS_INDUSTRIAIS_VEICULOS_RECEBIDOS_MES',
]);

// Subtítulos que compõem a soma da linha de Título "HC Total"
const SUBTITULOS_SOMA_HC_TOTAL = new Set([
  'HC PRÓPRIOS',
  'HC 3ºS (FIXOS)',
  'HC 3ºS (TEMPORÁRIOS)',
  'HC (ESTAGIÁRIOS)',
]);

interface CentroOperacionalInfo {
  centro: string;
  unidade: string;
  tipo_operacao: 'INDUSTRIAL' | 'FLORESTAL' | string;
}

type PayloadEstendido = DashboardPayload & {
  ultima_atualizacao_bq?: string;
  contagem_comentarios?: Record<string, number>;
  centros_operacionais?: CentroOperacionalInfo[];
};

type SalvarApontamentoFn = (params: {
  indicador: string;
  unidade: string;
  ano: number;
  mes: number;
  valor: number | null;
}) => Promise<void>;

type SalvarMetaFn = (params: {
  indicador: string;
  ano: number;
  meta: number | null;
}) => Promise<void>;

interface CalculadoSubtitulo {
  ind: CatalogoItem;
  temFilhos: boolean;
  unidadesFilhas: string[];
  mapaUnidades: Map<string, Map<number, RegistroMatriz>>;
  mesesPorAno: Record<number, Record<string, number>>;
  resumoPorAno: Record<number, number | null>;
  metaSub: number | null;
}

// Função utilitária para limpar sufixos (UNI), (UNF), [SAPET], [LOGMETER] do nome da unidade
function extrairUnidadeBase(nomeUnidade: string): string {
  return nomeUnidade
    .replace(/\s*\((UNI|UNF|SAPET|LOGMETER)\)/gi, '')
    .replace(/\s*\[(UNI|UNF|SAPET|LOGMETER)\]/gi, '')
    .trim();
}

function normalizarChaveCidade(texto: string): string {
  return extrairUnidadeBase(texto)
    .split('/')[0]
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\bSP\b/gi, '')
    .replace(/[^A-Z0-9 ]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

function formatarUnidadeComCentros(
  nomeExibicao: string,
  unidadeOriginal: string,
  tituloGrupo: string,
  subtituloInd: string,
  centrosCadastrados: CentroOperacionalInfo[]
): string {
  if (!centrosCadastrados || centrosCadastrados.length === 0) return nomeExibicao;

  const chaveAlvo = normalizarChaveCidade(unidadeOriginal);
  if (!chaveAlvo) return nomeExibicao;

  const contexto = `${tituloGrupo} | ${subtituloInd} | ${unidadeOriginal}`.toUpperCase();
  let escopo: 'INDUSTRIAL' | 'FLORESTAL' | 'AMBOS' = 'AMBOS';

  if (
    /\bUNF\b/.test(contexto) ||
    contexto.includes('PORTARIAS MADEIRA') ||
    contexto.includes('FLORESTAL')
  ) {
    escopo = 'FLORESTAL';
  } else if (
    /\bUNI\b/.test(contexto) ||
    contexto.includes('PORTARIAS INDUSTRIAIS') ||
    contexto.includes('INDUSTRIAL')
  ) {
    escopo = 'INDUSTRIAL';
  }

  const doMesmoLocal = centrosCadastrados.filter((c) => {
    const chaveBanco = normalizarChaveCidade(c.unidade);
    return (
      chaveBanco === chaveAlvo ||
      chaveBanco.startsWith(chaveAlvo) ||
      chaveAlvo.startsWith(chaveBanco)
    );
  });

  if (doMesmoLocal.length === 0) return nomeExibicao;

  const filtradosPorEscopo =
    escopo === 'AMBOS'
      ? doMesmoLocal
      : doMesmoLocal.filter((c) => c.tipo_operacao.toUpperCase() === escopo);

  const listaFinal = filtradosPorEscopo.length > 0 ? filtradosPorEscopo : doMesmoLocal;
  const codigosUnicos = Array.from(new Set(listaFinal.map((c) => c.centro)));

  return codigosUnicos.length > 0
    ? `${nomeExibicao} (${codigosUnicos.join(', ')})`
    : nomeExibicao;
}

// Colgroup compartilhado para garantir alinhamento milimétrico entre Cabeçalho fixo e Corpo rolável
function ColunasPadraoMatriz() {
  return (
    <colgroup>
      <col style={{ width: 'auto', minWidth: '330px' }} />
      {ANOS_VISIVEIS.map((ano) => (
        <col key={`col-ano-${ano}`} style={{ width: '82px' }} />
      ))}
      <col style={{ width: '82px' }} />
      <col style={{ width: '12px' }} />
      {MESES_LABELS.map((mes) => (
        <col key={`col-mes-${mes}`} style={{ width: '76px' }} />
      ))}
      <col style={{ width: '12px' }} />
      <col style={{ width: '82px' }} />
      <col style={{ width: '92px' }} />
      <col style={{ width: '94px' }} />
    </colgroup>
  );
}

export function App() {
  const [payload, setPayload] = useState<PayloadEstendido>({ catalogo: [], dados: [] });
  const [erro, setErro] = useState<string | null>(null);
  const [avisoEdicao, setAvisoEdicao] = useState<string | null>(null);
  const [horarioSyncFallback, setHorarioSyncFallback] = useState<string>('');

  // Estados dos Cards Centrais (Comentários e Informações)
  const [alvoComentario, setAlvoComentario] = useState<AlvoComentario | null>(null);
  const [alvoInformacoes, setAlvoInformacoes] = useState<AlvoInformacoes | null>(null);
  const [usuarioAtual, setUsuarioAtual] = useState<string>('USUARIO A');
  const [perfilUsuario, setPerfilUsuario] = useState<PerfilAcesso>('APROVADOR');

  const atualizarContagemLocal = (chave: string, novaQtd: number) => {
    setPayload((prev) => ({
      ...prev,
      contagem_comentarios: {
        ...(prev.contagem_comentarios || {}),
        [chave]: novaQtd,
      },
    }));
  };

  const atualizarPremissaLocal = (slug: string, novaPremissa: string | null) => {
    setPayload((prev) => ({
      ...prev,
      catalogo: prev.catalogo.map((item) =>
        item.slug === slug ? { ...item, premissa: novaPremissa } : item
      ),
    }));
    setAlvoInformacoes((prev) =>
      prev && prev.indicador.slug === slug
        ? { ...prev, indicador: { ...prev.indicador, premissa: novaPremissa } }
        : prev
    );
  };

  // Controles de interface e geometria da curva em "S"
  const ABAS_SISTEMA = ['Dashboard', 'Indicadores', 'Cadastros', 'Chamados', 'Gestão'];
  const LARGURA_BOTAO = 116;

  // === PAINEL DE AJUSTE DA CURVA EM "S" ===
  const LARGURA_MIOLO_AZUL = 30;
  const ASA_CURVA = 100;
  const SUAVIDADE_S = 0.60;
  const ALTURA_ABA = 38;

  const [abaAtiva, setAbaAtiva] = useState<string>('Dashboard');
  const indiceAba = Math.max(0, ABAS_SISTEMA.indexOf(abaAtiva));

  const larguraSvgTotal = LARGURA_MIOLO_AZUL + ASA_CURVA * 2;
  const posXSvg = indiceAba * LARGURA_BOTAO + LARGURA_BOTAO / 2 - larguraSvgTotal / 2;

  const [anoDetalhe, setAnoDetalhe] = useState<number>(ANO_VIGENTE);
  const [direcaoMeses, setDirecaoMeses] = useState<'AVANCAR' | 'VOLTAR' | null>(null);
  const [chaveAnimacao, setChaveAnimacao] = useState<number>(0);
  const [animandoMeses, setAnimandoMeses] = useState<boolean>(false);
  const timerAnimRef = useRef<number | null>(null);

  const selecionarAno = (novoAno: number) => {
    if (novoAno === anoDetalhe) return;
    setDirecaoMeses(novoAno > anoDetalhe ? 'AVANCAR' : 'VOLTAR');
    setAnoDetalhe(novoAno);
    setChaveAnimacao((k) => k + 1);
    setAnimandoMeses(true);

    if (timerAnimRef.current) {
      window.clearTimeout(timerAnimRef.current);
    }
    timerAnimRef.current = window.setTimeout(() => {
      setAnimandoMeses(false);
    }, 320);
  };

  useEffect(() => {
    return () => {
      if (timerAnimRef.current) {
        window.clearTimeout(timerAnimRef.current);
      }
    };
  }, []);

  const paridadeAnim = chaveAnimacao % 2 === 0 ? 'a' : 'b';
  const classeAnimacaoMes = !animandoMeses
    ? ''
    : direcaoMeses === 'AVANCAR'
    ? `anim-mes-avancar-${paridadeAnim}`
    : direcaoMeses === 'VOLTAR'
    ? `anim-mes-voltar-${paridadeAnim}`
    : '';

  const [busca, setBusca] = useState('');
  const [filtroModo, setFiltroModo] = useState<'TODOS' | 'AUTOMA' | 'MANUAL'>('TODOS');

  // Multi-select Dropdown de Unidades
  const [unidadesSelecionadas, setUnidadesSelecionadas] = useState<string[]>([]);
  const [dropdownUnidadesAberto, setDropdownUnidadesAberto] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Acordeões
  const [titulosExpandidos, setTitulosExpandidos] = useState<Record<string, boolean>>({});
  const [subtitulosExpandidos, setSubtitulosExpandidos] = useState<Record<string, boolean>>({});

  const carregarDados = async (inicializarAcordeoes = false) => {
    setErro(null);
    try {
      const res = await axios.get<PayloadEstendido>(`${API_BASE}/dashboard/matriz`);
      setPayload(res.data);

      const agora = new Date();
      const dataFmt = agora.toLocaleDateString('pt-BR');
      const horaFmt = agora.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      setHorarioSyncFallback(`${dataFmt} às ${horaFmt}`);

      if (inicializarAcordeoes) {
        const initTitulos: Record<string, boolean> = {};
        res.data.catalogo.forEach((c) => {
          initTitulos[c.titulo] = true;
        });
        setTitulosExpandidos(initTitulos);
        if (res.data.catalogo.length > 0) {
          setSubtitulosExpandidos({ [res.data.catalogo[0].slug]: true });
        }
      }
    } catch {
      setErro(
        'Não foi possível conectar à API FastAPI (http://127.0.0.1:8000). Verifique se o uvicorn está rodando.'
      );
    }
  };

  useEffect(() => {
    carregarDados(true);
  }, []);

  // Fecha o dropdown de unidades ao clicar fora
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownUnidadesAberto(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Salva apontamento manual no banco e sincroniza também indicadores derivados (FTE / % SGS / Média Dia)
  const salvarApontamentoManual: SalvarApontamentoFn = async ({
    indicador,
    unidade,
    ano,
    mes,
    valor,
  }) => {
    setAvisoEdicao(null);
    try {
      await axios.post(`${API_BASE}/apontamentos/manual`, {
        indicador,
        unidade,
        ano,
        mes,
        valor,
      });

      const SLUG_HE_HORAS = 'HC_TOTAL_HORAS_EXTRAS_HORAS';
      const SLUG_ENT = 'OPERACOES_PORTARIAS_MADEIRA_TEMPO_CICLO_TEMPO_DE_ENTRADA_BALANCA_E_PESAGEM_MIN';
      const SLUG_SAI = 'OPERACOES_PORTARIAS_MADEIRA_TEMPO_CICLO_TEMPO_DE_SAIDA_E_KIT_MIN';
      const SLUG_PAT = 'OPERACOES_PORTARIAS_MADEIRA_TEMPO_CICLO_PATIO_UNF_MIN';
      const SLUG_VM_MAD = 'OPERACOES_PORTARIAS_MADEIRA_VEICULOS_RECEBIDOS_MES';
      const SLUG_VM_IND = 'OPERACOES_PORTARIAS_INDUSTRIAIS_VEICULOS_RECEBIDOS_MES';

      if (
        indicador === SLUG_HE_HORAS ||
        indicador === SLUG_ENT ||
        indicador === SLUG_SAI ||
        indicador === SLUG_PAT ||
        indicador === SLUG_VM_MAD ||
        indicador === SLUG_VM_IND
      ) {
        // Recarrega do backend para refletir imediatamente os indicadores filhos derivados
        await carregarDados(false);
        return;
      }

      setPayload((prev) => {
        let encontrou = false;
        const novosDados = prev.dados.map((reg) => {
          if (reg.indicador === indicador && reg.unidade === unidade && reg.ano === ano) {
            encontrou = true;
            const novosMeses = { ...reg.meses };
            if (valor === null) {
              delete novosMeses[String(mes)];
            } else {
              novosMeses[String(mes)] = valor;
            }
            return { ...reg, meses: novosMeses };
          }
          return reg;
        });

        if (!encontrou && valor !== null) {
          novosDados.push({
            indicador,
            unidade,
            ano,
            meses: { [String(mes)]: valor },
            meta: null,
          });
        }

        return { ...prev, dados: novosDados };
      });
    } catch (err: unknown) {
      let msg = 'Falha ao salvar apontamento no banco de dados.';
      if (axios.isAxiosError(err) && err.response?.data?.detail) {
        msg = String(err.response.data.detail);
      }
      setAvisoEdicao(msg);
      throw new Error(msg);
    }
  };

  const podeEditarMeta = perfilUsuario === 'APROVADOR' || perfilUsuario === 'ADMIN';

  const salvarMetaIndicador: SalvarMetaFn = async ({ indicador, ano, meta }) => {
    setAvisoEdicao(null);
    try {
      await axios.put(`${API_BASE}/metas/${indicador}`, {
        ano,
        unidade: 'CONSOLIDADO',
        perfil_usuario: perfilUsuario,
        meta,
      });

      setPayload((prev) => {
        let atualizouAlgum = false;
        const novosDados = prev.dados.map((reg) => {
          if (reg.indicador === indicador && reg.ano === ano) {
            atualizouAlgum = true;
            return { ...reg, meta };
          }
          return reg;
        });

        // Caso o indicador esteja com todas as células vazias no ano, cria registro âncora para guardar a meta
        if (!atualizouAlgum && meta !== null) {
          novosDados.push({
            indicador,
            unidade: 'CONSOLIDADO',
            ano,
            meses: {},
            meta,
          });
        }

        return { ...prev, dados: novosDados };
      });
    } catch (err: unknown) {
      let msg = 'Falha ao salvar a meta no banco de dados.';
      if (axios.isAxiosError(err) && err.response?.data?.detail) {
        msg = String(err.response.data.detail);
      }
      setAvisoEdicao(msg);
      throw new Error(msg);
    }
  };

  // 1. Verifica se um indicador do catálogo é Automático ou Manual
  const isIndicadorAutomatico = useMemo(() => {
    const slugsComBq = new Set<string>(SLUGS_AUTOMATIZADOS);
    payload.dados.forEach((d: RegistroMatriz & { origem?: string }) => {
      if (d.origem === 'BIGQUERY') {
        slugsComBq.add(d.indicador);
      }
    });
    return (item: CatalogoItem & { status_automacao?: string }) =>
      item.status_automacao === 'AUTOMATICO' || slugsComBq.has(item.slug);
  }, [payload.dados]);

  // 2. Mapa por Título avaliando TODOS os indicadores daquele grupo no catálogo completo
  const statusGrupoPorTitulo = useMemo(() => {
    const porTitulo = new Map<string, CatalogoItem[]>();
    payload.catalogo.forEach((item) => {
      if (!porTitulo.has(item.titulo)) porTitulo.set(item.titulo, []);
      porTitulo.get(item.titulo)!.push(item);
    });

    const resultado: Record<string, 'TODOS_AUTO' | 'TODOS_MANUAL' | 'MISTO'> = {};
    porTitulo.forEach((lista, titulo) => {
      const qtdAuto = lista.filter((i) => isIndicadorAutomatico(i)).length;
      if (qtdAuto === lista.length) {
        resultado[titulo] = 'TODOS_AUTO';
      } else if (qtdAuto === 0) {
        resultado[titulo] = 'TODOS_MANUAL';
      } else {
        resultado[titulo] = 'MISTO';
      }
    });
    return resultado;
  }, [payload.catalogo, isIndicadorAutomatico]);

  // Pré-calcula a janela RN01 (30 + 7 dias) para os 12 meses do ano selecionado
  const statusJanelaPorMes = useMemo(() => {
    const agora = new Date();
    return MESES_LABELS.map((_, idx) => verificarJanelaEdicaoRN01(anoDetalhe, idx + 1, agora));
  }, [anoDetalhe]);

  // Contadores dinâmicos para os botões Automa. (X) e Manual (Y)
  const contadoresAutomacao = useMemo(() => {
    let automa = 0;
    let manual = 0;
    payload.catalogo.forEach((item) => {
      if (isIndicadorAutomatico(item)) automa++;
      else manual++;
    });
    return { automa, manual };
  }, [payload.catalogo, isIndicadorAutomatico]);

  // Lista única e limpa de unidades (incluindo unidades cadastradas em unidades_padrao)
  const unidadesDisponiveis = useMemo(() => {
    const setUnid = new Set<string>();
    payload.catalogo.forEach((c) => {
      (c.unidades_padrao || []).forEach((u) => {
        if (u && u !== 'CONSOLIDADO') setUnid.add(extrairUnidadeBase(u));
      });
    });
    payload.dados.forEach((d) => {
      if (d.unidade && d.unidade !== 'CONSOLIDADO') {
        setUnid.add(extrairUnidadeBase(d.unidade));
      }
    });
    return Array.from(setUnid).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [payload.catalogo, payload.dados]);

  const alternarUnidade = (unidadeBase: string) => {
    setUnidadesSelecionadas((prev) =>
      prev.includes(unidadeBase)
        ? prev.filter((u) => u !== unidadeBase)
        : [...prev, unidadeBase]
    );
  };

  // Filtra catálogo por Busca Textual + Toggle Automa./Manual
  const gruposPorTitulo = useMemo(() => {
    const termo = busca.trim().toLowerCase();
    const mapa = new Map<string, CatalogoItem[]>();

    payload.catalogo.forEach((item) => {
      const ehAutoma = isIndicadorAutomatico(item);
      if (filtroModo === 'AUTOMA' && !ehAutoma) return;
      if (filtroModo === 'MANUAL' && ehAutoma) return;

      if (
        termo &&
        !item.titulo.toLowerCase().includes(termo) &&
        !item.subtitulo.toLowerCase().includes(termo)
      ) {
        return;
      }
      if (!mapa.has(item.titulo)) mapa.set(item.titulo, []);
      mapa.get(item.titulo)!.push(item);
    });

    return Array.from(mapa.entries());
  }, [payload.catalogo, busca, filtroModo, isIndicadorAutomatico]);

  // Mapa de metas por (indicador|ano) para indicadores cujas unidades estejam 100% vazias
  const mapaMetasGlobal = useMemo(() => {
    const m = new Map<string, number | null>();
    payload.dados.forEach((reg) => {
      if (reg.meta !== null && reg.meta !== undefined) {
        m.set(`${reg.indicador}|${reg.ano}`, reg.meta);
      }
    });
    return m;
  }, [payload.dados]);

  // Indexa registros filtrando pelas múltiplas unidades selecionadas
  const indiceDados = useMemo(() => {
    const idx = new Map<string, Map<string, Map<number, RegistroMatriz>>>();
    payload.dados.forEach((reg) => {
      if (unidadesSelecionadas.length > 0 && reg.unidade !== 'CONSOLIDADO') {
        const base = extrairUnidadeBase(reg.unidade);
        if (!unidadesSelecionadas.includes(base)) {
          return;
        }
      }
      if (!idx.has(reg.indicador)) idx.set(reg.indicador, new Map());
      const porUnidade = idx.get(reg.indicador)!;
      if (!porUnidade.has(reg.unidade)) porUnidade.set(reg.unidade, new Map());
      porUnidade.get(reg.unidade)!.set(reg.ano, reg);
    });
    return idx;
  }, [payload.dados, unidadesSelecionadas]);

  const expandirTudo = (abrir: boolean) => {
    const tMap: Record<string, boolean> = {};
    const sMap: Record<string, boolean> = {};
    payload.catalogo.forEach((c) => {
      tMap[c.titulo] = abrir;
      sMap[c.slug] = abrir;
    });
    setTitulosExpandidos(tMap);
    setSubtitulosExpandidos(sMap);
  };

  const textoResumoUnidades =
    unidadesSelecionadas.length === 0
      ? 'TODAS AS UNIDADES'
      : unidadesSelecionadas.length === 1
      ? unidadesSelecionadas[0]
      : `${unidadesSelecionadas.length} UNIDADES SELEC.`;

  const horarioBigQuery = payload.ultima_atualizacao_bq || horarioSyncFallback || '--/--/---- às --:--';

  return (
    <div className="h-screen overflow-hidden flex flex-col bg-[#f4f6f9]">
      {/* ================= CABEÇALHO FIXO (z-[60] ACIMA DE TODA A MATRIZ) ================= */}
      <header className="shrink-0 relative z-[60] shadow-md">
        <div className="bg-[#03267f] text-white px-5 pt-3 pb-2.5 flex items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <img
                src="/assets/atlas_branco.png"
                alt="ATLAS"
                className="h-5 w-auto object-contain mix-blend-screen"
              />
              <span className="text-white/80 font-semibold text-lg leading-none">•</span>
              <h1 className="text-lg md:text-xl font-bold tracking-tight leading-none">
                TORRE DE CONTROLE KPI&apos;s | SUPORTE OPERAÇÕES
              </h1>
            </div>
            <p className="text-[11px] text-blue-100/90 mt-1.5 font-normal">
              Base Histórica Consolidada (2025-{ANO_VIGENTE}) &amp; Automação BigQuery ({horarioBigQuery})
            </p>
          </div>

          <div className="shrink-0">
            <img
              src="/assets/suzano_branco.png"
              alt="Suzano"
              className="h-8 md:h-9 w-auto object-contain"
            />
          </div>
        </div>

        <div className="relative h-[38px] w-full bg-[#e9ecef] border-b border-slate-300 select-none">
          <div className="absolute inset-0 overflow-hidden pointer-events-none z-0">
            <svg
              width={larguraSvgTotal + 80}
              height={ALTURA_ABA + 2}
              viewBox={`0 0 ${larguraSvgTotal + 80} ${ALTURA_ABA + 2}`}
              style={{
                transform: `translate3d(${posXSvg - 40}px, -1px, 0)`,
              }}
              className="absolute top-0 left-0 transition-transform duration-300 ease-out"
            >
              <rect
                x="0"
                y="0"
                width={40 + ASA_CURVA + LARGURA_MIOLO_AZUL / 2}
                height={ALTURA_ABA + 2}
                fill="#03267f"
                className={`transition-opacity duration-200 ${
                  indiceAba === 0 ? 'opacity-100' : 'opacity-0'
                }`}
              />
              <path
                fill="#03267f"
                d={`
                  M ${40},0
                  L ${40 + larguraSvgTotal},0
                  C ${40 + larguraSvgTotal - ASA_CURVA * SUAVIDADE_S},0 ${40 + ASA_CURVA + LARGURA_MIOLO_AZUL + ASA_CURVA * SUAVIDADE_S},${ALTURA_ABA + 2} ${40 + ASA_CURVA + LARGURA_MIOLO_AZUL},${ALTURA_ABA + 2}
                  L ${40 + ASA_CURVA},${ALTURA_ABA + 2}
                  C ${40 + ASA_CURVA * (1 - SUAVIDADE_S)},${ALTURA_ABA + 2} ${40 + ASA_CURVA * SUAVIDADE_S},0 ${40},0
                  Z
                `}
              />
            </svg>
          </div>

          <div className="relative z-10 h-full pr-5 flex items-center justify-between gap-3">
            <nav className="flex items-center h-full shrink-0">
              {ABAS_SISTEMA.map((item) => {
                const selecionada = item === abaAtiva;
                return (
                  <button
                    key={item}
                    type="button"
                    style={{ width: LARGURA_BOTAO }}
                    onClick={() => setAbaAtiva(item)}
                    className={`h-full text-[13.5px] transition-colors duration-200 flex items-center justify-center cursor-pointer shrink-0 focus:outline-none focus-visible:outline-none ${
                      selecionada
                        ? 'text-white font-semibold'
                        : 'text-[#03267f] font-normal hover:text-[#001b5e]'
                    }`}
                  >
                    {item}
                  </button>
                );
              })}
            </nav>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  id="inp_busca_indicador"
                  type="text"
                  placeholder="Buscar indicador..."
                  value={busca}
                  onChange={(e) => setBusca(e.target.value)}
                  className="bg-white text-slate-800 text-xs rounded pl-8 pr-2.5 py-1 w-44 border border-[#03267f]/50 focus:border-[#03267f] focus:outline-none"
                />
              </div>

              <div ref={dropdownRef} className="relative w-48">
                <button
                  id="dbox_unidades"
                  type="button"
                  onClick={() => setDropdownUnidadesAberto((prev) => !prev)}
                  className="bg-white text-slate-800 text-xs font-medium rounded px-2.5 py-1 w-full border border-[#03267f]/50 flex items-center justify-between gap-2 hover:border-[#03267f] cursor-pointer"
                >
                  <span className="truncate">{textoResumoUnidades}</span>
                  <ChevronDown className="w-3.5 h-3.5 text-slate-600 shrink-0" />
                </button>

                {dropdownUnidadesAberto && (
                  <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-slate-300 rounded shadow-xl z-[70] max-h-72 flex flex-col">
                    <div className="px-2.5 py-1.5 border-b border-slate-200 flex items-center justify-between bg-slate-50 rounded-t">
                      <span className="text-[11px] font-semibold text-slate-600">
                        Selecionar Centros
                      </span>
                      {unidadesSelecionadas.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setUnidadesSelecionadas([])}
                          className="text-[11px] text-[#03267f] hover:underline font-medium cursor-pointer"
                        >
                          Limpar ({unidadesSelecionadas.length})
                        </button>
                      )}
                    </div>

                    <div className="overflow-y-auto py-1">
                      <button
                        type="button"
                        onClick={() => setUnidadesSelecionadas([])}
                        className="w-full px-2.5 py-1.5 text-left text-xs hover:bg-blue-50 flex items-center gap-2 font-semibold text-slate-800 cursor-pointer"
                      >
                        <div
                          className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
                            unidadesSelecionadas.length === 0
                              ? 'bg-[#03267f] border-[#03267f] text-white'
                              : 'border-slate-400 bg-white'
                          }`}
                        >
                          {unidadesSelecionadas.length === 0 && <Check className="w-2.5 h-2.5" />}
                        </div>
                        <span className="truncate">TODAS AS UNIDADES</span>
                      </button>

                      {unidadesDisponiveis.map((u) => {
                        const marcado = unidadesSelecionadas.includes(u);
                        return (
                          <button
                            key={u}
                            type="button"
                            onClick={() => alternarUnidade(u)}
                            className="w-full px-2.5 py-1.5 text-left text-xs hover:bg-blue-50 flex items-center gap-2 text-slate-700 cursor-pointer"
                          >
                            <div
                              className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
                                marcado
                                  ? 'bg-[#03267f] border-[#03267f] text-white'
                                  : 'border-slate-400 bg-white'
                              }`}
                            >
                              {marcado && <Check className="w-2.5 h-2.5" />}
                            </div>
                            <span className="truncate">{u}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <button
                id="btt_ger_exp_rec_all"
                type="button"
                onClick={() => expandirTudo(true)}
                className="bg-[#2f5597] hover:bg-[#244379] text-white text-xs font-medium px-2.5 py-1 rounded flex items-center gap-1 cursor-pointer transition-colors"
              >
                <ChevronsUpDown className="w-3.5 h-3.5" /> Expandir
              </button>

              <button
                type="button"
                onClick={() => expandirTudo(false)}
                className="bg-[#2f5597] hover:bg-[#244379] text-white text-xs font-medium px-2.5 py-1 rounded flex items-center gap-1 cursor-pointer transition-colors"
              >
                <ChevronsDownUp className="w-3.5 h-3.5" /> Recolher
              </button>

              <button
                id="btt_automatico"
                type="button"
                onClick={() =>
                  setFiltroModo((prev) => (prev === 'AUTOMA' ? 'TODOS' : 'AUTOMA'))
                }
                className={`text-xs font-semibold px-2.5 py-1 rounded transition-colors cursor-pointer border ${
                  filtroModo === 'AUTOMA'
                    ? 'bg-[#007836] text-white border-[#005a28] ring-2 ring-[#007836]/30'
                    : 'bg-[#002060] hover:bg-[#032e85] text-white border-[#002060]'
                }`}
              >
                Automa. ({contadoresAutomacao.automa})
              </button>

              <button
                id="btt_manual"
                type="button"
                onClick={() =>
                  setFiltroModo((prev) => (prev === 'MANUAL' ? 'TODOS' : 'MANUAL'))
                }
                className={`text-xs font-semibold px-2.5 py-1 rounded transition-colors cursor-pointer border ${
                  filtroModo === 'MANUAL'
                    ? 'bg-[#d97706] text-white border-[#b45309] ring-2 ring-amber-500/30'
                    : 'bg-[#002060] hover:bg-[#032e85] text-white border-[#002060]'
                }`}
              >
                Manual ({contadoresAutomacao.manual})
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* ================= ÁREA DE CONTEÚDO: TÍTULOS CONGELADOS + ROLAGEM SEPARADA ABAIXO ================= */}
      <main className="flex-1 px-3 pt-2 pb-3 overflow-hidden flex flex-col">
        {erro && (
          <div className="shrink-0 bg-red-50 border border-red-300 text-red-800 px-4 py-1.5 rounded mb-2 text-xs">
            {erro}
          </div>
        )}

        {avisoEdicao && (
          <div className="shrink-0 bg-amber-50 border border-amber-300 text-amber-900 px-4 py-1.5 rounded mb-2 text-xs flex items-center justify-between">
            <span>{avisoEdicao}</span>
            <button
              type="button"
              onClick={() => setAvisoEdicao(null)}
              className="font-bold text-amber-800 hover:underline cursor-pointer ml-4"
            >
              Fechar
            </button>
          </div>
        )}

        <div className="flex-1 overflow-x-auto overflow-y-hidden ocultar-scrollbar flex flex-col">
          <div className="min-w-[1862px] w-full flex-1 flex flex-col overflow-hidden">
            {/* PARTE 1: BARRA DE TÍTULOS DAS COLUNAS 100% CONGELADA */}
            <div className="shrink-0">
              <table className="w-full tabela-atlas table-fixed text-xs whitespace-nowrap tabular-nums">
                <ColunasPadraoMatriz />
                <thead>
                  <tr className="h-[34px] select-none">
                    <th className="sticky left-0 z-50 bg-[#002060] text-white text-left px-3 font-semibold frame-topo frame-esq grade-header-escuro rounded-tl-lg">
                      Indicador / Unidade Operacional
                    </th>
                    {ANOS_VISIVEIS.map((ano) => {
                      const ativo = ano === anoDetalhe;
                      return (
                        <th
                          key={ano}
                          onClick={() => selecionarAno(ano)}
                          title="Clique para exibir os meses deste ano"
                          className={`relative z-[45] text-center font-bold cursor-pointer transition-colors frame-topo grade-header-escuro ${
                            ativo
                              ? 'bg-[#8eaadb] text-[#002060]'
                              : 'bg-[#002060] text-white hover:bg-[#002b80]'
                          }`}
                        >
                          {ano}
                        </th>
                      );
                    })}
                    <th className="relative z-[45] bg-[#002060] text-center text-white font-semibold frame-topo frame-dir grade-header-escuro rounded-tr-lg">
                      YoY
                    </th>

                    <th className="w-3 bg-transparent border-none p-0" />

                    {MESES_LABELS.map((mes, idx) => {
                      const janelaMes = statusJanelaPorMes[idx];
                      return (
                        <th
                          key={mes}
                          title={`${mes}/${anoDetalhe}: ${janelaMes.motivo}`}
                          className={`relative z-40 text-[#002060] text-center font-bold frame-topo grade-header-mes ${
                            janelaMes.aberta ? 'bg-[#a3bce6]' : 'bg-[#8eaadb]'
                          } ${idx === 0 ? 'frame-esq rounded-tl-lg' : ''} ${
                            idx === 11 ? 'frame-dir rounded-tr-lg' : ''
                          } ${classeAnimacaoMes}`}
                        >
                          <div className="flex items-center justify-center gap-1">
                            <span>{mes}</span>
                            {janelaMes.aberta && (
                              <Pencil className="w-2.5 h-2.5 text-[#002060] shrink-0" />
                            )}
                          </div>
                        </th>
                      );
                    })}

                    <th className="w-3 bg-transparent border-none p-0" />

                    <th className="relative z-[45] bg-[#1e293b] text-white text-center font-semibold frame-topo frame-esq grade-header-escuro rounded-tl-lg">
                      META
                    </th>
                    <th className="relative z-[45] bg-[#002060] text-white text-center font-semibold frame-topo grade-header-escuro">
                      Informações
                    </th>
                    <th className="relative z-[45] bg-[#002060] text-white text-center font-semibold frame-topo frame-dir grade-header-escuro rounded-tr-lg">
                      Comentários
                    </th>
                  </tr>
                </thead>
              </table>
            </div>

            {/* PARTE 2: ÁREA DE ROLAGEM VERTICAL EXCLUSIVA DOS INDICADORES */}
            <div className="flex-1 overflow-y-auto overflow-x-clip ocultar-scrollbar-vertical pb-1">
              <table className="w-full tabela-atlas table-fixed text-xs whitespace-nowrap tabular-nums">
                <ColunasPadraoMatriz />
                <tbody>
                  {/* Linha âncora de 0px sem colSpan: alinhamento milimétrico em qualquer zoom */}
                  <tr aria-hidden="true" className="h-0 leading-none pointer-events-none select-none">
                    <td className="p-0 border-none h-0" />
                    {ANOS_VISIVEIS.map((ano) => (
                      <td key={`anc-ano-${ano}`} className="p-0 border-none h-0" />
                    ))}
                    <td className="p-0 border-none h-0" />
                    <td className="p-0 border-none h-0" />
                    {MESES_LABELS.map((mes) => (
                      <td key={`anc-mes-${mes}`} className="p-0 border-none h-0" />
                    ))}
                    <td className="p-0 border-none h-0" />
                    <td className="p-0 border-none h-0" />
                    <td className="p-0 border-none h-0" />
                    <td className="p-0 border-none h-0" />
                  </tr>

                  {gruposPorTitulo.map(([titulo, itens], idxGrupo) => {
                    const tituloAberto = !!titulosExpandidos[titulo];
                    const ehUltimoGrupo = idxGrupo === gruposPorTitulo.length - 1;

                    return (
                      <FragmentGrupoTitulo
                        key={titulo}
                        titulo={titulo}
                        itens={itens}
                        tituloAberto={tituloAberto}
                        ehUltimoGrupo={ehUltimoGrupo}
                        statusAutomacaoGrupo={statusGrupoPorTitulo[titulo] || 'MISTO'}
                        onToggleTitulo={() =>
                          setTitulosExpandidos((prev) => ({ ...prev, [titulo]: !prev[titulo] }))
                        }
                        subtitulosExpandidos={subtitulosExpandidos}
                        onToggleSubtitulo={(slug) =>
                          setSubtitulosExpandidos((prev) => ({ ...prev, [slug]: !prev[slug] }))
                        }
                        indiceDados={indiceDados}
                        unidadesSelecionadas={unidadesSelecionadas}
                        mapaMetasGlobal={mapaMetasGlobal}
                        anoDetalhe={anoDetalhe}
                        classeAnimacaoMes={classeAnimacaoMes}
                        isIndicadorAutomatico={isIndicadorAutomatico}
                        statusJanelaPorMes={statusJanelaPorMes}
                        onSalvarApontamento={salvarApontamentoManual}
                        onErroValidacao={(msg) => setAvisoEdicao(msg)}
                        contagemComentarios={payload.contagem_comentarios || {}}
                        onAbrirComentarios={(alvo) => setAlvoComentario(alvo)}
                        onAbrirInformacoes={(alvo) => setAlvoInformacoes(alvo)}
                        centrosOperacionais={payload.centros_operacionais || []}
                        podeEditarMeta={podeEditarMeta}
                        onSalvarMeta={salvarMetaIndicador}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </main>

      {alvoComentario && (
        <ModalComentarios
          alvo={alvoComentario}
          usuarioAtual={usuarioAtual}
          onTrocarUsuario={setUsuarioAtual}
          onClose={() => setAlvoComentario(null)}
          onAtualizarContagem={atualizarContagemLocal}
        />
      )}

      {alvoInformacoes && (
        <ModalInformacoes
          alvo={alvoInformacoes}
          perfilUsuario={perfilUsuario}
          onTrocarPerfil={setPerfilUsuario}
          onClose={() => setAlvoInformacoes(null)}
          onPremissaAtualizada={atualizarPremissaLocal}
        />
      )}
    </div>
  );
}

interface GrupoProps {
  titulo: string;
  itens: CatalogoItem[];
  tituloAberto: boolean;
  ehUltimoGrupo: boolean;
  statusAutomacaoGrupo: 'TODOS_AUTO' | 'TODOS_MANUAL' | 'MISTO';
  onToggleTitulo: () => void;
  subtitulosExpandidos: Record<string, boolean>;
  onToggleSubtitulo: (slug: string) => void;
  indiceDados: Map<string, Map<string, Map<number, RegistroMatriz>>>;
  unidadesSelecionadas: string[];
  mapaMetasGlobal: Map<string, number | null>;
  anoDetalhe: number;
  classeAnimacaoMes: string;
  isIndicadorAutomatico: (item: CatalogoItem) => boolean;
  statusJanelaPorMes: { aberta: boolean; motivo: string }[];
  onSalvarApontamento: SalvarApontamentoFn;
  onErroValidacao: (msg: string) => void;
  contagemComentarios: Record<string, number>;
  onAbrirComentarios: (alvo: AlvoComentario) => void;
  onAbrirInformacoes: (alvo: AlvoInformacoes) => void;
  centrosOperacionais: CentroOperacionalInfo[];
  podeEditarMeta: boolean;
  onSalvarMeta: SalvarMetaFn;
}

function FragmentGrupoTitulo({
  titulo,
  itens,
  tituloAberto,
  ehUltimoGrupo,
  statusAutomacaoGrupo,
  onToggleTitulo,
  subtitulosExpandidos,
  onToggleSubtitulo,
  indiceDados,
  unidadesSelecionadas,
  mapaMetasGlobal,
  anoDetalhe,
  classeAnimacaoMes,
  isIndicadorAutomatico,
  statusJanelaPorMes,
  onSalvarApontamento,
  onErroValidacao,
  contagemComentarios,
  onAbrirComentarios,
  onAbrirInformacoes,
  centrosOperacionais,
  podeEditarMeta,
  onSalvarMeta,
}: GrupoProps) {
  const tituloEhUltimaLinhaDaTabela = ehUltimoGrupo && (!tituloAberto || itens.length === 0);

  // Pré-calcula todos os subtítulos do grupo (incluindo unidades vazias de unidades_padrao e regras de 3 eixos)
  const calculadosPorItem: CalculadoSubtitulo[] = itens.map((ind) => {
    const mapaUnidades = indiceDados.get(ind.slug) || new Map<string, Map<number, RegistroMatriz>>();

    // Mescla a lista ordenada de centros do catálogo (unidades_padrao) com quaisquer centros presentes em dados
    const padraoFiltrado = (ind.unidades_padrao || []).filter((u) => {
      if (!u || u === 'CONSOLIDADO') return false;
      if (unidadesSelecionadas.length === 0) return true;
      return unidadesSelecionadas.includes(extrairUnidadeBase(u));
    });

    const extrasDados = Array.from(mapaUnidades.keys()).filter(
      (u) => u !== 'CONSOLIDADO' && !padraoFiltrado.includes(u)
    );

    const unidadesFilhas = [...padraoFiltrado, ...extrasDados];
    const temFilhos = (ind.unidades_padrao && ind.unidades_padrao.length > 0) || unidadesFilhas.length > 0;

    const mesesPorAno: Record<number, Record<string, number>> = {};
    const resumoPorAno: Record<number, number | null> = {};

    ANOS_VISIVEIS.forEach((a) => {
      if (!temFilhos) {
        const mesesCons = mapaUnidades.get('CONSOLIDADO')?.get(a)?.meses || {};
        mesesPorAno[a] = mesesCons;
        resumoPorAno[a] = calcularResumoAnual(mesesCons, ind.regra_anual);
      } else {
        const resMeses: Record<string, number> = {};
        for (let m = 1; m <= 12; m++) {
          const vals: number[] = [];
          unidadesFilhas.forEach((u) => {
            const v = mapaUnidades.get(u)?.get(a)?.meses?.[String(m)];
            if (v !== null && v !== undefined) vals.push(v);
          });
          const consolidadoMes = calcularConsolidadoMensal(vals, ind.regra_mensal || 'SOMA');
          if (consolidadoMes !== null) {
            resMeses[String(m)] = consolidadoMes;
          }
        }
        mesesPorAno[a] = resMeses;

        // Calcula o fechamento anual de cada centro e aplica a regra anual específica do Subtítulo
        const anuaisCentros: number[] = [];
        unidadesFilhas.forEach((u) => {
          const anualCentro = calcularResumoAnual(mapaUnidades.get(u)?.get(a)?.meses, ind.regra_anual);
          if (anualCentro !== null && anualCentro !== undefined) {
            anuaisCentros.push(anualCentro);
          }
        });

        resumoPorAno[a] = calcularResumoAnualSubtitulo(anuaisCentros, resMeses, ind);
      }
    });

    const primeiraChaveComDado = Array.from(mapaUnidades.keys())[0];
    const metaSub =
      (primeiraChaveComDado
        ? mapaUnidades.get(primeiraChaveComDado)?.get(anoDetalhe)?.meta
        : null) ??
      mapaMetasGlobal.get(`${ind.slug}|${anoDetalhe}`) ??
      null;

    return {
      ind,
      temFilhos,
      unidadesFilhas,
      mapaUnidades,
      mesesPorAno,
      resumoPorAno,
      metaSub,
    };
  });

  // Consolidação especial na linha azul-escura de Título "HC Total" (= soma dos 4 subtítulos de Headcount)
  const ehHcTotal = titulo.trim().toUpperCase() === 'HC TOTAL';
  const itensSomaHc = ehHcTotal
    ? calculadosPorItem.filter((c) => SUBTITULOS_SOMA_HC_TOTAL.has(c.ind.subtitulo.trim().toUpperCase()))
    : [];

  const resumoTituloPorAno: Record<number, number | null> = {};
  const mesesTituloDetalhe: Record<string, number | null> = {};

  if (ehHcTotal && itensSomaHc.length > 0) {
    ANOS_VISIVEIS.forEach((a) => {
      const valsAno = itensSomaHc
        .map((c) => c.resumoPorAno[a])
        .filter((v): v is number => v !== null && v !== undefined);
      resumoTituloPorAno[a] = valsAno.length > 0 ? valsAno.reduce((acc, v) => acc + v, 0) : null;
    });

    for (let m = 1; m <= 12; m++) {
      const valsMes = itensSomaHc
        .map((c) => c.mesesPorAno[anoDetalhe]?.[String(m)])
        .filter((v): v is number => v !== null && v !== undefined);
      mesesTituloDetalhe[String(m)] = valsMes.length > 0 ? valsMes.reduce((acc, v) => acc + v, 0) : null;
    }
  }

  const yoyTitulo =
    ehHcTotal && itensSomaHc.length > 0
      ? calcularYoY(resumoTituloPorAno[anoDetalhe], resumoTituloPorAno[anoDetalhe - 1], 'INTEIRO')
      : '';

  return (
    <>
      <tr onClick={onToggleTitulo} className="h-[30px] text-white font-bold cursor-pointer group">
        <td
          className={`sticky left-0 z-30 bg-[#002060] group-hover:bg-[#002b80] px-3 frame-esq grade-titulo ${
            tituloEhUltimaLinhaDaTabela ? 'frame-base rounded-bl-lg' : ''
          }`}
        >
          <div className="flex items-center gap-1.5 overflow-hidden">
            {tituloAberto ? (
              <ChevronDown className="w-4 h-4 shrink-0" />
            ) : (
              <ChevronRight className="w-4 h-4 shrink-0" />
            )}
            {statusAutomacaoGrupo !== 'MISTO' && (
              <MarcadorStatus
                tipo={statusAutomacaoGrupo === 'TODOS_AUTO' ? 'AUTO' : 'MANUAL'}
                nivel="TITULO"
              />
            )}
            <span className="truncate">{titulo}</span>
          </div>
        </td>

        {ehHcTotal && itensSomaHc.length > 0 ? (
          <>
            {ANOS_VISIVEIS.map((ano) => (
              <td
                key={ano}
                className={`relative z-20 px-2.5 text-right bg-[#002060] group-hover:bg-[#002b80] grade-titulo ${
                  tituloEhUltimaLinhaDaTabela ? 'frame-base' : ''
                }`}
              >
                {formatarValor(resumoTituloPorAno[ano], 'INTEIRO')}
              </td>
            ))}
            <td
              className={`relative z-20 px-2 text-right bg-[#002060] group-hover:bg-[#002b80] frame-dir grade-titulo ${
                tituloEhUltimaLinhaDaTabela ? 'frame-base rounded-br-lg' : ''
              }`}
            >
              {yoyTitulo}
            </td>

            <td className="w-3 bg-transparent border-none p-0" />

            {MESES_LABELS.map((_, idx) => {
              const ehJan = idx === 0;
              const ehDez = idx === 11;
              return (
                <td
                  key={idx}
                  className={`relative z-10 px-2 text-right bg-[#002060] group-hover:bg-[#002b80] grade-titulo ${
                    ehJan ? 'frame-esq' : ''
                  } ${ehDez ? 'frame-dir' : ''} ${
                    tituloEhUltimaLinhaDaTabela ? 'frame-base' : ''
                  } ${tituloEhUltimaLinhaDaTabela && ehJan ? 'rounded-bl-lg' : ''} ${
                    tituloEhUltimaLinhaDaTabela && ehDez ? 'rounded-br-lg' : ''
                  } ${classeAnimacaoMes}`}
                >
                  {formatarValor(mesesTituloDetalhe[String(idx + 1)], 'INTEIRO')}
                </td>
              );
            })}
          </>
        ) : (
          <>
            <td
              colSpan={4}
              className={`relative z-20 bg-[#002060] group-hover:bg-[#002b80] frame-dir grade-titulo ${
                tituloEhUltimaLinhaDaTabela ? 'frame-base rounded-br-lg' : ''
              }`}
            />

            <td className="w-3 bg-transparent border-none p-0" />

            <td
              colSpan={12}
              className={`relative z-10 bg-[#002060] group-hover:bg-[#002b80] frame-esq frame-dir grade-titulo ${
                tituloEhUltimaLinhaDaTabela ? 'frame-base rounded-b-lg' : ''
              } ${classeAnimacaoMes}`}
            />
          </>
        )}

        <td className="w-3 bg-transparent border-none p-0" />

        <td
          colSpan={3}
          className={`relative z-20 bg-[#002060] group-hover:bg-[#002b80] frame-esq frame-dir grade-titulo ${
            tituloEhUltimaLinhaDaTabela ? 'frame-base rounded-b-lg' : ''
          }`}
        />
      </tr>

      {tituloAberto &&
        calculadosPorItem.map((calc, idxItem) => {
          const { ind, temFilhos, unidadesFilhas, mapaUnidades, mesesPorAno, resumoPorAno, metaSub } = calc;
          const subAberto = !!subtitulosExpandidos[ind.slug];
          const ehUltimoSubtituloGeral = ehUltimoGrupo && idxItem === calculadosPorItem.length - 1;
          const ehAutomatico = isIndicadorAutomatico(ind);
          const mesesDetalhe = mesesPorAno[anoDetalhe] || {};
          const yoySub = calcularYoY(
            resumoPorAno[anoDetalhe],
            resumoPorAno[anoDetalhe - 1],
            ind.formato_dado
          );

          return (
            <SubtituloBloco
              key={ind.slug}
              titulo={titulo}
              ind={ind}
              ehAutomatico={ehAutomatico}
              exibirMarcadorNoSubtitulo={statusAutomacaoGrupo === 'MISTO'}
              temFilhos={temFilhos}
              subAberto={subAberto}
              ehUltimoSubtituloGeral={ehUltimoSubtituloGeral}
              onToggleSubtitulo={() => onToggleSubtitulo(ind.slug)}
              resumoPorAno={resumoPorAno}
              mesesDetalhe={mesesDetalhe}
              yoySub={yoySub}
              metaSub={metaSub}
              unidadesFilhas={unidadesFilhas}
              mapaUnidades={mapaUnidades}
              anoDetalhe={anoDetalhe}
              classeAnimacaoMes={classeAnimacaoMes}
              statusJanelaPorMes={statusJanelaPorMes}
              onSalvarApontamento={onSalvarApontamento}
              onErroValidacao={onErroValidacao}
              contagemComentarios={contagemComentarios}
              onAbrirComentarios={onAbrirComentarios}
              onAbrirInformacoes={onAbrirInformacoes}
              centrosOperacionais={centrosOperacionais}
              podeEditarMeta={podeEditarMeta}
              onSalvarMeta={onSalvarMeta}
            />
          );
        })}
    </>
  );
}

function SubtituloBloco({
  titulo,
  ind,
  ehAutomatico,
  exibirMarcadorNoSubtitulo,
  temFilhos,
  subAberto,
  ehUltimoSubtituloGeral,
  onToggleSubtitulo,
  resumoPorAno,
  mesesDetalhe,
  yoySub,
  metaSub,
  unidadesFilhas,
  mapaUnidades,
  anoDetalhe,
  classeAnimacaoMes,
  statusJanelaPorMes,
  onSalvarApontamento,
  onErroValidacao,
  contagemComentarios,
  onAbrirComentarios,
  onAbrirInformacoes,
  centrosOperacionais,
  podeEditarMeta,
  onSalvarMeta,
}: {
  titulo: string;
  ind: CatalogoItem;
  ehAutomatico: boolean;
  exibirMarcadorNoSubtitulo: boolean;
  temFilhos: boolean;
  subAberto: boolean;
  ehUltimoSubtituloGeral: boolean;
  onToggleSubtitulo: () => void;
  resumoPorAno: Record<number, number | null>;
  mesesDetalhe: Record<string, number>;
  yoySub: string;
  metaSub: number | null;
  unidadesFilhas: string[];
  mapaUnidades: Map<string, Map<number, RegistroMatriz>>;
  anoDetalhe: number;
  classeAnimacaoMes: string;
  statusJanelaPorMes: { aberta: boolean; motivo: string }[];
  onSalvarApontamento: SalvarApontamentoFn;
  onErroValidacao: (msg: string) => void;
  contagemComentarios: Record<string, number>;
  onAbrirComentarios: (alvo: AlvoComentario) => void;
  onAbrirInformacoes: (alvo: AlvoInformacoes) => void;
  centrosOperacionais: CentroOperacionalInfo[];
  podeEditarMeta: boolean;
  onSalvarMeta: SalvarMetaFn;
}) {
  const subEhUltimaLinhaDaTabela = ehUltimoSubtituloGeral && (!temFilhos || !subAberto || unidadesFilhas.length === 0);
  const permiteEdicaoManualIndicador = !ehAutomatico && !ind.is_calculado;

  const obterTextoPrazoCelula = (idxMes: number, linhaConsolidadaComFilhos: boolean): string => {
    if (ehAutomatico) return 'Indicador automatizado. Edição bloqueada';
    if (ind.is_calculado) return 'Indicador calculado por fórmula. Edição bloqueada';
    if (linhaConsolidadaComFilhos) {
      return `${statusJanelaPorMes[idxMes].motivo} (edite nas unidades abaixo)`;
    }
    return statusJanelaPorMes[idxMes].motivo;
  };

  // Monta séries para quando o usuário clica em "Informações" no Subtítulo (todos os centros)
  const abrirInfoSubtitulo = (e: React.MouseEvent) => {
    e.stopPropagation();
    const series: SerieGraficoLinha[] =
      temFilhos && unidadesFilhas.length > 0
        ? unidadesFilhas.map((u) => ({
            nome: u.replace(/\s*\[(SAPET|LOGMETER)\]/i, '').trim(),
            meses: mapaUnidades.get(u)?.get(anoDetalhe)?.meses || {},
          }))
        : [
            {
              nome: ind.subtitulo,
              meses: mesesDetalhe,
            },
          ];

    onAbrirInformacoes({
      titulo,
      indicador: ind,
      ehAutomatico,
      unidadeFoco: 'CONSOLIDADO',
      ano: anoDetalhe,
      meta: metaSub,
      series,
    });
  };

  const qtdComentSub = contagemComentarios[`${ind.slug}|CONSOLIDADO|${anoDetalhe}`] || 0;

  return (
    <>
      {/* Linha de Subtítulo (#B4C6E7) */}
      <tr
        onClick={() => temFilhos && onToggleSubtitulo()}
        className={`h-[28px] text-slate-900 font-bold group ${temFilhos ? 'cursor-pointer' : ''}`}
      >
        <td
          className={`sticky left-0 z-30 bg-[#b4c6e7] group-hover:bg-[#a6bce3] px-3 frame-esq grade-subtitulo ${
            subEhUltimaLinhaDaTabela ? 'frame-base rounded-bl-lg' : ''
          }`}
        >
          <div className="flex items-center gap-1.5 overflow-hidden">
            {temFilhos ? (
              subAberto ? (
                <ChevronDown className="w-3.5 h-3.5 text-slate-700 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-slate-700 shrink-0" />
              )
            ) : (
              <span className="w-3.5 inline-block shrink-0" />
            )}
            {exibirMarcadorNoSubtitulo && (
              <MarcadorStatus
                tipo={ehAutomatico ? 'AUTO' : 'MANUAL'}
                nivel="SUBTITULO"
              />
            )}
            <span className="truncate">{ind.subtitulo}</span>
          </div>
        </td>

        {ANOS_VISIVEIS.map((ano) => (
          <td
            key={ano}
            className={`relative z-20 px-2.5 text-right grade-subtitulo ${
              subEhUltimaLinhaDaTabela ? 'frame-base' : ''
            } ${
              ano === anoDetalhe
                ? 'bg-[#9fb7e2] font-extrabold'
                : 'bg-[#b4c6e7] group-hover:bg-[#a6bce3]'
            }`}
          >
            {formatarValor(resumoPorAno[ano], ind.formato_dado)}
          </td>
        ))}

        <td
          className={`relative z-20 px-2 text-right font-bold bg-[#b4c6e7] group-hover:bg-[#a6bce3] frame-dir grade-subtitulo ${
            subEhUltimaLinhaDaTabela ? 'frame-base rounded-br-lg' : ''
          }`}
        >
          {yoySub}
        </td>

        <td className="w-3 bg-transparent border-none p-0" />

        {MESES_LABELS.map((_, idx) => {
          const ehJan = idx === 0;
          const ehDez = idx === 11;
          const editavelConsolidado =
            !temFilhos && permiteEdicaoManualIndicador && statusJanelaPorMes[idx].aberta;

          const classBase = `relative z-10 px-2 text-right bg-[#b4c6e7] group-hover:bg-[#a6bce3] grade-subtitulo ${
            ehJan ? 'frame-esq' : ''
          } ${ehDez ? 'frame-dir' : ''} ${subEhUltimaLinhaDaTabela ? 'frame-base' : ''} ${
            subEhUltimaLinhaDaTabela && ehJan ? 'rounded-bl-lg' : ''
          } ${subEhUltimaLinhaDaTabela && ehDez ? 'rounded-br-lg' : ''} ${classeAnimacaoMes}`;

          return (
            <CelulaMesEditavel
              key={idx}
              valorAtual={mesesDetalhe[String(idx + 1)]}
              formato={ind.formato_dado}
              editavel={editavelConsolidado}
              textoPrazo={
                editavelConsolidado
                  ? statusJanelaPorMes[idx].motivo
                  : obterTextoPrazoCelula(idx, temFilhos)
              }
              previaPremissa={ind.premissa}
              classNameBase={classBase}
              varianteFundo="SUBTITULO"
              onErroValidacao={onErroValidacao}
              onSalvar={(novoValor) =>
                onSalvarApontamento({
                  indicador: ind.slug,
                  unidade: 'CONSOLIDADO',
                  ano: anoDetalhe,
                  mes: idx + 1,
                  valor: novoValor,
                })
              }
            />
          );
        })}

        <td className="w-3 bg-transparent border-none p-0" />

        <CelulaMetaEditavel
          metaAtual={metaSub}
          formato={ind.formato_dado}
          editavel={podeEditarMeta}
          ano={anoDetalhe}
          subEhUltimaLinhaDaTabela={subEhUltimaLinhaDaTabela}
          onErroValidacao={onErroValidacao}
          onSalvar={(novaMeta) =>
            onSalvarMeta({
              indicador: ind.slug,
              ano: anoDetalhe,
              meta: novaMeta,
            })
          }
        />

        {/* Coluna Informações (Subtítulo = mostra todos os centros no gráfico) */}
        <td
          onClick={abrirInfoSubtitulo}
          title="Ver premissas, gráfico de todos os centros e detalhes"
          className={`relative z-20 px-2 text-center bg-[#b4c6e7] group-hover:bg-[#a6bce3] hover:!bg-[#9bb3de] cursor-pointer grade-subtitulo ${
            subEhUltimaLinhaDaTabela ? 'frame-base' : ''
          }`}
        >
          <Info className="w-3.5 h-3.5 inline text-[#03267f]" />
        </td>

        {/* Coluna Comentários */}
        <td
          onClick={(e) => {
            e.stopPropagation();
            onAbrirComentarios({
              titulo,
              subtitulo: ind.subtitulo,
              indicadorSlug: ind.slug,
              unidade: 'CONSOLIDADO',
              ano: anoDetalhe,
            });
          }}
          title="Abrir comentários desta linha"
          className={`relative z-20 px-2 text-center bg-[#b4c6e7] group-hover:bg-[#a6bce3] hover:!bg-[#9bb3de] cursor-pointer frame-dir grade-subtitulo ${
            subEhUltimaLinhaDaTabela ? 'frame-base rounded-br-lg' : ''
          }`}
        >
          <div className="inline-flex items-center justify-center gap-1">
            <MessageSquare
              className={`w-3.5 h-3.5 ${
                qtdComentSub > 0 ? 'text-[#03267f] fill-[#03267f]/15' : 'text-slate-700'
              }`}
            />
            {qtdComentSub > 0 && (
              <span className="text-[10px] font-extrabold text-[#03267f]">{qtdComentSub}</span>
            )}
          </div>
        </td>
      </tr>

      {/* Linhas de Unidades / Centros (Filhos — incluindo centros 100% vazios) */}
      {temFilhos &&
        subAberto &&
        unidadesFilhas.map((unidade, idxUnid) => {
          const ehUltimaLinhaGeral =
            ehUltimoSubtituloGeral && idxUnid === unidadesFilhas.length - 1;

          const porAno = mapaUnidades.get(unidade) || new Map();
          const resAnos: Record<number, number | null> = {};
          ANOS_VISIVEIS.forEach((a) => {
            resAnos[a] = calcularResumoAnual(porAno.get(a)?.meses, ind.regra_anual);
          });
          const mesesUnid = porAno.get(anoDetalhe)?.meses || {};
          const metaUnid = porAno.get(anoDetalhe)?.meta ?? metaSub;
          const yoyUnid = calcularYoY(
            resAnos[anoDetalhe],
            resAnos[anoDetalhe - 1],
            ind.formato_dado
          );

          const matchTag = unidade.match(/\[(SAPET|LOGMETER)\]/i);
          const nomeExibicao = unidade.replace(/\s*\[(SAPET|LOGMETER)\]/i, '').trim();
          const qtdComentUnid = contagemComentarios[`${ind.slug}|${unidade}|${anoDetalhe}`] || 0;

          return (
            <tr key={`${ind.slug}-${unidade}`} className="h-[26px] text-slate-800 group">
              <td
                className={`sticky left-0 z-30 bg-white group-hover:bg-slate-50 pl-8 pr-3 frame-esq grade-branca ${
                  ehUltimaLinhaGeral ? 'frame-base rounded-bl-lg' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2 overflow-hidden">
                  <span className="truncate">{nomeExibicao}</span>
                  {matchTag && (
                    <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-blue-100 text-blue-800 shrink-0">
                      {matchTag[1]}
                    </span>
                  )}
                </div>
              </td>

              {ANOS_VISIVEIS.map((ano) => (
                <td
                  key={ano}
                  className={`relative z-20 px-2.5 text-right grade-branca ${
                    ehUltimaLinhaGeral ? 'frame-base' : ''
                  } ${
                    ano === anoDetalhe
                      ? 'font-semibold bg-[#eef4ff] group-hover:bg-[#e5edff]'
                      : 'bg-white group-hover:bg-slate-50'
                  }`}
                >
                  {formatarValor(resAnos[ano], ind.formato_dado)}
                </td>
              ))}

              <td
                className={`relative z-20 px-2 text-right font-medium bg-white group-hover:bg-slate-50 frame-dir grade-branca ${
                  ehUltimaLinhaGeral ? 'frame-base rounded-br-lg' : ''
                }`}
              >
                {yoyUnid}
              </td>

              <td className="w-3 bg-transparent border-none p-0" />

              {MESES_LABELS.map((_, idx) => {
                const ehJan = idx === 0;
                const ehDez = idx === 11;
                const editavelUnidade =
                  permiteEdicaoManualIndicador && statusJanelaPorMes[idx].aberta;

                const classBase = `relative z-10 px-2 text-right bg-white group-hover:bg-slate-50 grade-branca ${
                  ehJan ? 'frame-esq' : ''
                } ${ehDez ? 'frame-dir' : ''} ${ehUltimaLinhaGeral ? 'frame-base' : ''} ${
                  ehUltimaLinhaGeral && ehJan ? 'rounded-bl-lg' : ''
                } ${ehUltimaLinhaGeral && ehDez ? 'rounded-br-lg' : ''} ${classeAnimacaoMes}`;

                return (
                  <CelulaMesEditavel
                    key={idx}
                    valorAtual={mesesUnid[String(idx + 1)]}
                    formato={ind.formato_dado}
                    editavel={editavelUnidade}
                    textoPrazo={
                      editavelUnidade
                        ? statusJanelaPorMes[idx].motivo
                        : obterTextoPrazoCelula(idx, false)
                    }
                    previaPremissa={ind.premissa}
                    classNameBase={classBase}
                    varianteFundo="BRANCO"
                    onErroValidacao={onErroValidacao}
                    onSalvar={(novoValor) =>
                      onSalvarApontamento({
                        indicador: ind.slug,
                        unidade,
                        ano: anoDetalhe,
                        mes: idx + 1,
                        valor: novoValor,
                      })
                    }
                  />
                );
              })}

              <td className="w-3 bg-transparent border-none p-0" />

              <td
                className={`relative z-20 px-2.5 text-center bg-white group-hover:bg-slate-50 text-slate-400 frame-esq grade-branca ${
                  ehUltimaLinhaGeral ? 'frame-base rounded-bl-lg' : ''
                }`}
              >
                -
              </td>

              {/* Coluna Informações (Unidade = mostra exclusivamente o gráfico deste centro + códigos SAP) */}
              <td
                onClick={() => {
                  const rotuloUnidadeComCentros = formatarUnidadeComCentros(
                    nomeExibicao,
                    unidade,
                    titulo,
                    ind.subtitulo,
                    centrosOperacionais
                  );
                  onAbrirInformacoes({
                    titulo,
                    indicador: ind,
                    ehAutomatico,
                    unidadeFoco: unidade,
                    ano: anoDetalhe,
                    meta: metaUnid,
                    series: [
                      {
                        nome: rotuloUnidadeComCentros,
                        meses: mesesUnid,
                      },
                    ],
                  });
                }}
                title={`Ver informações e gráfico de ${nomeExibicao}`}
                className={`relative z-20 px-2 text-center bg-white group-hover:bg-slate-50 hover:!bg-blue-50 cursor-pointer grade-branca ${
                  ehUltimaLinhaGeral ? 'frame-base' : ''
                }`}
              >
                <Info className="w-3.5 h-3.5 inline text-slate-400 hover:text-[#03267f]" />
              </td>

              {/* Coluna Comentários */}
              <td
                onClick={() =>
                  onAbrirComentarios({
                    titulo,
                    subtitulo: ind.subtitulo,
                    indicadorSlug: ind.slug,
                    unidade,
                    ano: anoDetalhe,
                  })
                }
                title="Abrir comentários desta unidade"
                className={`relative z-20 px-2 text-center bg-white group-hover:bg-slate-50 hover:!bg-blue-50 cursor-pointer frame-dir grade-branca ${
                  ehUltimaLinhaGeral ? 'frame-base rounded-br-lg' : ''
                }`}
              >
                <div className="inline-flex items-center justify-center gap-1">
                  <MessageSquare
                    className={`w-3.5 h-3.5 ${
                      qtdComentUnid > 0
                        ? 'text-[#03267f] fill-[#03267f]/15'
                        : 'text-slate-400 hover:text-slate-700'
                    }`}
                  />
                  {qtdComentUnid > 0 && (
                    <span className="text-[10px] font-bold text-[#03267f]">{qtdComentUnid}</span>
                  )}
                </div>
              </td>
            </tr>
          );
        })}
    </>
  );
}

/** RF11: Célula mensal com edição inline + Tooltip customizado (Prazo da Janela + Prévia de Premissas) */
function CelulaMesEditavel({
  valorAtual,
  formato,
  editavel,
  textoPrazo,
  previaPremissa,
  classNameBase,
  varianteFundo,
  onSalvar,
  onErroValidacao,
}: {
  valorAtual: number | undefined;
  formato: CatalogoItem['formato_dado'];
  editavel: boolean;
  textoPrazo: string;
  previaPremissa: string | null;
  classNameBase: string;
  varianteFundo: 'BRANCO' | 'SUBTITULO';
  onSalvar: (novoValor: number | null) => Promise<void>;
  onErroValidacao: (msg: string) => void;
}) {
  const [editando, setEditando] = useState(false);
  const [texto, setTexto] = useState('');
  const [statusSave, setStatusSave] = useState<'IDLE' | 'SALVANDO' | 'SALVO' | 'ERRO'>('IDLE');
  const [posHover, setPosHover] = useState<{ x: number; y: number } | null>(null);
  const canceladoRef = useRef(false);

  const handleMouseEnter = (e: React.MouseEvent<HTMLTableCellElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setPosHover({
      x: Math.min(window.innerWidth - 320, Math.max(12, rect.left + rect.width / 2 - 140)),
      y: rect.bottom + 6,
    });
  };

  const iniciarEdicao = (e: React.MouseEvent) => {
    if (!editavel) return;
    e.stopPropagation();
    setPosHover(null);
    canceladoRef.current = false;
    setTexto(formatarParaEdicao(valorAtual, formato));
    setEditando(true);
  };

  const finalizarEdicao = async () => {
    if (canceladoRef.current) {
      canceladoRef.current = false;
      setEditando(false);
      return;
    }

    setEditando(false);
    const resultado = converterInputParaBanco(texto, formato);
    if (!resultado.ok) {
      setStatusSave('ERRO');
      onErroValidacao(resultado.erro);
      window.setTimeout(() => setStatusSave('IDLE'), 1500);
      return;
    }

    const atualNormalizado = valorAtual === undefined ? null : valorAtual;
    const semAlteracao =
      resultado.valor === null && atualNormalizado === null
        ? true
        : resultado.valor !== null &&
          atualNormalizado !== null &&
          Math.abs(resultado.valor - atualNormalizado) < 1e-9;

    if (semAlteracao) return;

    setStatusSave('SALVANDO');
    try {
      await onSalvar(resultado.valor);
      setStatusSave('SALVO');
      window.setTimeout(() => setStatusSave('IDLE'), 900);
    } catch {
      setStatusSave('ERRO');
      window.setTimeout(() => setStatusSave('IDLE'), 1800);
    }
  };

  const premissaResumida =
    previaPremissa && previaPremissa.trim().length > 125
      ? `${previaPremissa.trim().slice(0, 125)}...`
      : previaPremissa?.trim() || null;

  const tooltipFlutuante =
    posHover &&
    !editando &&
    createPortal(
      <div
        style={{ left: posHover.x, top: posHover.y }}
        className="fixed z-[9999] pointer-events-none bg-slate-900 text-white text-[11px] px-3 py-2 rounded-lg shadow-xl border border-slate-700 w-max max-w-[310px] whitespace-normal text-left leading-snug"
      >
        <div className="font-semibold text-white">{textoPrazo}</div>
        {premissaResumida && (
          <div className="text-slate-300 font-normal mt-1 pt-1 border-t border-slate-700/80">
            <span className="text-blue-300 font-semibold">Premissa: </span>
            {premissaResumida}
          </div>
        )}
      </div>,
      document.body
    );

  if (!editavel) {
    return (
      <td
        onMouseEnter={handleMouseEnter}
        onMouseLeave={() => setPosHover(null)}
        className={classNameBase}
      >
        {formatarValor(valorAtual, formato) || '\u00A0'}
        {tooltipFlutuante}
      </td>
    );
  }

  const classeDestaqueEditavel =
    statusSave === 'SALVO'
      ? '!bg-emerald-50 text-emerald-900'
      : statusSave === 'ERRO'
      ? '!bg-red-50 text-red-900'
      : varianteFundo === 'BRANCO'
      ? '!bg-[#fffdf5] hover:!bg-[#fef9e7] cursor-text'
      : '!bg-[#c2d3f0] hover:!bg-[#b5c9ec] cursor-text';

  if (editando) {
    return (
      <td onClick={(e) => e.stopPropagation()} className={`${classNameBase} !p-0.5`}>
        <input
          id="cell_edit_inline"
          type="text"
          autoFocus
          value={texto}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setTexto(e.target.value)}
          onBlur={finalizarEdicao}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              canceladoRef.current = true;
              setEditando(false);
            }
          }}
          placeholder={formato === 'HORA' ? '00:00:00' : '0'}
          className="w-full h-[21px] px-1.5 text-right text-xs font-semibold text-slate-900 bg-white rounded-[2px] ring-2 ring-[#03267f] focus:outline-none tabular-nums"
        />
      </td>
    );
  }

  return (
    <td
      onClick={iniciarEdicao}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={() => setPosHover(null)}
      className={`${classNameBase} ${classeDestaqueEditavel} transition-colors`}
    >
      <span className={statusSave === 'SALVANDO' ? 'text-slate-400' : ''}>
        {formatarValor(valorAtual, formato) || '\u00A0'}
      </span>
      {tooltipFlutuante}
    </td>
  );
}

/** Marcador semafórico hierárquico (🟢 Automático / 🔴 Manual) com Tooltip instantâneo */
function MarcadorStatus({
  tipo,
  nivel,
}: {
  tipo: 'AUTO' | 'MANUAL';
  nivel: 'TITULO' | 'SUBTITULO';
}) {
  const [posTooltip, setPosTooltip] = useState<{ x: number; y: number } | null>(null);

  const mensagem =
    nivel === 'TITULO'
      ? tipo === 'AUTO'
        ? 'Todos os indicadores abaixo estão automatizados. Edição bloqueada'
        : 'Todos os indicadores abaixo não podem ser automatizados. Os dados devem ser inseridos manualmente'
      : tipo === 'AUTO'
      ? 'Indicador automatizado. Edição bloqueada'
      : 'Indicador sem automação. Insira os dados manualmente';

  const classesCor =
    tipo === 'AUTO'
      ? 'bg-[#22c55e] ring-2 ring-[#22c55e]/30 shadow-[0_0_6px_rgba(34,197,94,0.55)]'
      : 'bg-[#ef4444] ring-2 ring-[#ef4444]/30 shadow-[0_0_6px_rgba(239,68,68,0.55)]';

  return (
    <span
      onMouseEnter={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        setPosTooltip({ x: rect.right + 12, y: rect.top + rect.height / 2 });
      }}
      onMouseLeave={() => setPosTooltip(null)}
      onClick={(e) => e.stopPropagation()}
      className="inline-flex items-center justify-center shrink-0 py-1 px-0.5 cursor-help"
    >
      <span className={`w-2.5 h-2.5 rounded-full inline-block ${classesCor}`} />

      {posTooltip && (
        <span
          style={{ left: posTooltip.x, top: posTooltip.y }}
          className="fixed -translate-y-1/2 z-[9999] pointer-events-none bg-slate-900 text-white text-[11px] font-medium px-3 py-2 rounded shadow-xl border border-slate-700 whitespace-normal w-max max-w-[440px] leading-snug text-left"
        >
          {mensagem}
        </span>
      )}
    </span>
  );
}

/** RF11: Célula da coluna META editável inline para perfis >= Aprovador */
function CelulaMetaEditavel({
  metaAtual,
  formato,
  editavel,
  ano,
  subEhUltimaLinhaDaTabela,
  onSalvar,
  onErroValidacao,
}: {
  metaAtual: number | null;
  formato: CatalogoItem['formato_dado'];
  editavel: boolean;
  ano: number;
  subEhUltimaLinhaDaTabela: boolean;
  onSalvar: (novaMeta: number | null) => Promise<void>;
  onErroValidacao: (msg: string) => void;
}) {
  const [editando, setEditando] = useState(false);
  const [texto, setTexto] = useState('');
  const [statusSave, setStatusSave] = useState<'IDLE' | 'SALVANDO' | 'SALVO' | 'ERRO'>('IDLE');
  const canceladoRef = useRef(false);

  const classBase = `relative z-20 px-2 text-center font-bold bg-[#1e293b] text-white frame-esq grade-header-escuro ${
    subEhUltimaLinhaDaTabela ? 'frame-base rounded-bl-lg' : ''
  }`;

  const iniciarEdicao = (e: React.MouseEvent) => {
    if (!editavel) return;
    e.stopPropagation();
    canceladoRef.current = false;
    setTexto(metaAtual !== null ? formatarParaEdicao(metaAtual, formato) : '');
    setEditando(true);
  };

  const finalizarEdicao = async () => {
    if (canceladoRef.current) {
      canceladoRef.current = false;
      setEditando(false);
      return;
    }

    setEditando(false);
    const limpo = texto.trim().toUpperCase();
    const resultado =
      limpo === '' || limpo === 'N/A' || limpo === '-'
        ? { ok: true as const, valor: null }
        : converterInputParaBanco(texto, formato);

    if (!resultado.ok) {
      setStatusSave('ERRO');
      onErroValidacao(resultado.erro);
      window.setTimeout(() => setStatusSave('IDLE'), 1500);
      return;
    }

    const semAlteracao =
      resultado.valor === null && metaAtual === null
        ? true
        : resultado.valor !== null &&
          metaAtual !== null &&
          Math.abs(resultado.valor - metaAtual) < 1e-9;

    if (semAlteracao) return;

    setStatusSave('SALVANDO');
    try {
      await onSalvar(resultado.valor);
      setStatusSave('SALVO');
      window.setTimeout(() => setStatusSave('IDLE'), 900);
    } catch {
      setStatusSave('ERRO');
      window.setTimeout(() => setStatusSave('IDLE'), 1800);
    }
  };

  if (editando) {
    return (
      <td onClick={(e) => e.stopPropagation()} className={`${classBase} !p-0.5`}>
        <input
          id="cell_edit_meta"
          type="text"
          autoFocus
          value={texto}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setTexto(e.target.value)}
          onBlur={finalizarEdicao}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              canceladoRef.current = true;
              setEditando(false);
            }
          }}
          placeholder={formato === 'HORA' ? '00:00:00' : 'N/A'}
          className="w-full h-[21px] px-1.5 text-center text-xs font-bold text-slate-900 bg-white rounded-[2px] ring-2 ring-blue-400 focus:outline-none tabular-nums"
        />
      </td>
    );
  }

  const corEstado =
    statusSave === 'SALVO'
      ? '!bg-emerald-800 text-emerald-100'
      : statusSave === 'ERRO'
      ? '!bg-red-900 text-red-100'
      : editavel
      ? 'hover:!bg-[#29384f] cursor-text'
      : 'cursor-default';

  return (
    <td
      onClick={iniciarEdicao}
      title={
        editavel
          ? `Clique para editar a meta de ${ano} (deixe vazio para N/A)`
          : 'Apenas perfil Aprovador ou superior pode editar metas'
      }
      className={`${classBase} ${corEstado} transition-colors`}
    >
      <span className={statusSave === 'SALVANDO' ? 'opacity-50' : ''}>
        {metaAtual !== null ? formatarValor(metaAtual, formato) : 'N/A'}
      </span>
    </td>
  );
}

export default App;
