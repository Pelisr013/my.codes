import os
import re
import calendar
import threading
from datetime import datetime, date, timedelta, timezone
from pathlib import Path
from typing import Optional, Literal
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Depends, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from google.cloud import bigquery
from sqlalchemy import select, func
from sqlalchemy.orm import Session
from dotenv import load_dotenv
from apscheduler.schedulers.background import BackgroundScheduler

import sync_service
import database
import json

load_dotenv()
database.init_db()

FUSO_BRASIL = timezone(timedelta(hours=-3))
PROJECT_ID = os.getenv("GCP_PROJECT_ID", "sz-dig-corp-business-prd")
QUERIES_DIR = Path(__file__).resolve().parent / "queries"

CUTOFF_POR_INDICADOR: dict[str, date] = {
    "PORTARIA_INDUSTRIAL_TOTAL_VEICULOS": date(2026, 11, 1),
}
CUTOFF_PADRAO = date(2026, 11, 1)

CENTROS_PADRAO = [
    "6300", "6303", "2283", "1064", "1301", "1240", "6100",
    "5400", "2282", "6878", "1102", "1101", "6800", "6810", "6811",
]

EXPURGOS_PADRAO = [
    "14 Virtual CDR", "20 CD AMERICANA", "22 CD AMERICANA CTR",
    "80 Suzanlog - Totem", "33 CDR SZ EXPEDIÇÃO", "82 Suzanlog - DSU1",
    "81 Triangulo", "86 Coopercarga", "41 Recebimento BC Infinity",
    "40 Expedição BC Infinity",
]

# Inicialização sob demanda (evita derrubar a API local se a credencial GCP expirar)
_bq_client: Optional[bigquery.Client] = None


def obter_bq_client() -> bigquery.Client:
    global _bq_client
    if _bq_client is None:
        _bq_client = bigquery.Client(project=PROJECT_ID)
    return _bq_client


# daemon=True evita travar o reload do Uvicorn no Windows
scheduler = BackgroundScheduler(timezone="America/Sao_Paulo", daemon=True)


def tarefa_agendada_07h():
    try:
        cliente = obter_bq_client()
        sync_service.executar_sincronizacao_bigquery(cliente, CUTOFF_POR_INDICADOR, CUTOFF_PADRAO)
    except Exception as exc:
        print(f"[AVISO SYNC BQ] Falha na sincronização em background: {exc}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        scheduler.add_job(
            tarefa_agendada_07h, "cron", hour=7, minute=0, id="sync_bq_07h", replace_existing=True
        )
        if not scheduler.running:
            scheduler.start()

        if sync_service.verificar_sincronizacao_pendente_hoje():
            threading.Thread(target=tarefa_agendada_07h, daemon=True).start()
    except Exception as exc:
        print(f"[AVISO LIFESPAN] Agendador iniciado com alerta: {exc}")

    yield

    try:
        if scheduler.running:
            scheduler.shutdown(wait=False)
    except Exception:
        pass


app = FastAPI(
    title="Suzano - Torre de Controle ATLAS API",
    version="1.0.0",
    docs_url="/docs",
    openapi_url="/openapi.json",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# --- Schemas Pydantic ---
class IndicadorResponse(BaseModel):
    ano: int
    mes: int
    centro: Optional[str] = None
    unidade: str
    indicador: str
    valor: float
    numerador: Optional[float] = None
    denominador: Optional[float] = None
    meta: Optional[float] = None
    origem: Literal["LEGADO", "BIGQUERY"]


class ObservacaoSchema(BaseModel):
    identificador_registro: str
    status_operacional: str
    observacao: Optional[str] = None
    usuario: Optional[str] = "Sistema/Operador"


class CentroConfigSchema(BaseModel):
    centro: str
    codigo: str
    unidade: str
    tipo_operacao: Literal["INDUSTRIAL", "FLORESTAL"]
    ativo: bool = True


class ExpurgoConfigSchema(BaseModel):
    centro: Optional[str] = None
    local_descarga: str
    data_inicio_vigencia: date
    ativo: bool = True


class ApontamentoManualPayload(BaseModel):
    ano: int
    mes: int
    unidade: str
    indicador: str
    valor: Optional[float] = None
    usuario: str = "operador.suzano"


class PremissaUpdatePayload(BaseModel):
    perfil_usuario: str
    premissa: Optional[str] = None


class ComentarioCreatePayload(BaseModel):
    ano: int
    indicador: str
    unidade: str
    usuario: str
    mensagem: str


class ComentarioUpdatePayload(BaseModel):
    usuario_solicitante: str
    mensagem: str


# --- Funções Auxiliares ---
def carregar_sql(nome_indicador: str) -> str:
    slug_formatado = nome_indicador.lower().strip().replace("-", "_")
    nome_arquivo = f"{slug_formatado}.sql"

    arquivos_encontrados = list(QUERIES_DIR.rglob(nome_arquivo)) if QUERIES_DIR.exists() else []
    if not arquivos_encontrados:
        raise HTTPException(
            status_code=404,
            detail=f"Arquivo '{nome_arquivo}' não encontrado em nenhuma subpasta de {QUERIES_DIR}.",
        )
    return arquivos_encontrados[0].read_text(encoding="utf-8")


def validar_janela_rn01(ano: int, mes: int) -> tuple[bool, str]:
    if mes < 1 or mes > 12:
        return False, "Mês inválido."

    hoje = datetime.now(FUSO_BRASIL).date()
    inicio_janela = date(ano, mes, 1)
    fim_janela = date(ano + 1, 1, 7) if mes == 12 else date(ano, mes + 1, 7)

    if hoje < inicio_janela:
        return False, f"Competência {mes:02d}/{ano} ainda não iniciou."
    if hoje > fim_janela:
        return (
            False,
            f"Prazo encerrado em {fim_janela.strftime('%d/%m/%Y')} (RN01: mês vigente + 7 dias).",
        )
    return True, "OK"


def indicador_possui_automacao_ativa(slug: str, db: Session) -> bool:
    slugs_mapeados_bq = set(sync_service.MAPA_SLUG_CATALOGO.values())
    if slug in slugs_mapeados_bq:
        return True

    nome_arq = f"{slug.lower()}.sql"
    if QUERIES_DIR.exists() and any(QUERIES_DIR.rglob(nome_arq)):
        return True

    existe_cache = db.scalar(
        select(database.IndicadorAutomacaoCache.id)
        .where(database.IndicadorAutomacaoCache.indicador == slug)
        .limit(1)
    )
    return existe_cache is not None


# --- Rotas de Configuração Operacional ---
@app.get("/api/v1/config/centros")
def listar_centros(db: Session = Depends(database.get_db)):
    return db.scalars(select(database.CentroOperacional)).all()


@app.post("/api/v1/config/centros")
def salvar_centro(dados: CentroConfigSchema, db: Session = Depends(database.get_db)):
    item = db.scalar(
        select(database.CentroOperacional).where(database.CentroOperacional.centro == dados.centro)
    )
    if not item:
        item = database.CentroOperacional(centro=dados.centro)
        db.add(item)
    item.codigo = dados.codigo
    item.unidade = dados.unidade
    item.tipo_operacao = dados.tipo_operacao
    item.ativo = dados.ativo
    db.commit()
    return {"status": "sucesso", "centro": dados.centro}


@app.get("/api/v1/config/expurgos")
def listar_expurgos(db: Session = Depends(database.get_db)):
    return db.scalars(select(database.ExpurgoLocalDescarga)).all()


@app.post("/api/v1/config/expurgos")
def salvar_expurgo(dados: ExpurgoConfigSchema, db: Session = Depends(database.get_db)):
    novo = database.ExpurgoLocalDescarga(
        centro=dados.centro,
        local_descarga=dados.local_descarga,
        data_inicio_vigencia=dados.data_inicio_vigencia,
        ativo=dados.ativo,
    )
    db.add(novo)
    db.commit()
    return {"status": "sucesso"}


# --- Rota Principal de Consulta Analítica ---
@app.get("/api/v1/indicadores/consulta", response_model=list[IndicadorResponse])
def consultar_indicadores(
    indicadores: list[str] = Query(...),
    data_inicio: date = Query(...),
    data_fim: date = Query(...),
    unidade: Optional[str] = Query(None),
    db: Session = Depends(database.get_db),
):
    if data_inicio > data_fim:
        raise HTTPException(status_code=400, detail="data_inicio deve ser anterior ou igual a data_fim.")

    resultado_final: list[dict] = []

    centros_db = list(
        db.scalars(
            select(database.CentroOperacional.centro).where(database.CentroOperacional.ativo == True)
        ).all()
    ) or CENTROS_PADRAO

    expurgos_db = list(
        db.scalars(
            select(database.ExpurgoLocalDescarga.local_descarga).where(
                database.ExpurgoLocalDescarga.ativo == True,
                database.ExpurgoLocalDescarga.data_inicio_vigencia <= data_fim,
            )
        ).all()
    ) or EXPURGOS_PADRAO

    for ind in indicadores:
        ind_slug = ind.upper().strip()
        cutoff_especifico = CUTOFF_POR_INDICADOR.get(ind_slug, CUTOFF_PADRAO)

        if data_inicio < cutoff_especifico:
            fim_legado = min(data_fim, cutoff_especifico)
            stmt = select(database.IndicadorLegado).where(
                database.IndicadorLegado.indicador == ind_slug
            )
            stmt = stmt.where(
                (database.IndicadorLegado.ano > data_inicio.year)
                | (
                    (database.IndicadorLegado.ano == data_inicio.year)
                    & (database.IndicadorLegado.mes >= data_inicio.month)
                )
            ).where(
                (database.IndicadorLegado.ano < fim_legado.year)
                | (
                    (database.IndicadorLegado.ano == fim_legado.year)
                    & (database.IndicadorLegado.mes <= fim_legado.month)
                )
            )
            if unidade:
                stmt = stmt.where(database.IndicadorLegado.unidade == unidade.upper())

            for leg in db.scalars(stmt).all():
                resultado_final.append(
                    {
                        "ano": leg.ano,
                        "mes": leg.mes,
                        "centro": leg.centro,
                        "unidade": leg.unidade,
                        "indicador": leg.indicador,
                        "valor": leg.valor,
                        "numerador": leg.numerador,
                        "denominador": leg.denominador,
                        "meta": None,
                        "origem": "LEGADO",
                    }
                )

        if data_fim >= cutoff_especifico:
            inicio_bq = max(data_inicio, cutoff_especifico)
            query_sql = carregar_sql(ind_slug)

            query_params = [
                bigquery.ScalarQueryParameter("data_corte", "DATE", cutoff_especifico),
                bigquery.ScalarQueryParameter("data_inicio", "DATE", inicio_bq),
                bigquery.ScalarQueryParameter("data_fim", "DATE", data_fim),
                bigquery.ArrayQueryParameter("centros_validos", "STRING", centros_db),
                bigquery.ArrayQueryParameter("locais_expurgo", "STRING", expurgos_db),
            ]
            job_config = bigquery.QueryJobConfig(query_parameters=query_params)
            query_job = obter_bq_client().query(query_sql, job_config=job_config)
            rows = [dict(row) for row in query_job.result()]

            for r in rows:
                if unidade and r.get("unidade") != unidade.upper():
                    continue
                r["origem"] = "BIGQUERY"
                r["meta"] = None
                resultado_final.append(r)

    for item in resultado_final:
        stmt_meta = select(database.MetaOperacional.meta).where(
            database.MetaOperacional.ano == item["ano"],
            database.MetaOperacional.mes == item["mes"],
            database.MetaOperacional.unidade == item["unidade"],
            database.MetaOperacional.indicador == item["indicador"],
        )
        meta_banco = db.scalar(stmt_meta)
        if meta_banco is not None:
            item["meta"] = meta_banco

    resultado_final.sort(key=lambda x: (-x["ano"], -x["mes"], x["unidade"]))
    return resultado_final


# --- Rota do Catálogo Hierárquico ---
@app.get("/api/v1/catalogo")
def obter_catalogo(db: Session = Depends(database.get_db)):
    itens = db.scalars(
        select(database.CatalogoIndicador)
        .where(database.CatalogoIndicador.ativo == True)
        .order_by(database.CatalogoIndicador.ordem_exibicao.asc())
    ).all()
    return [
        {
            "id": i.id,
            "titulo": i.titulo,
            "subtitulo": i.subtitulo,
            "slug": i.slug,
            "formato_dado": i.formato_dado,
            "regra_anual": i.regra_anual,
            "is_calculado": i.is_calculado,
            "premissa": i.premissa,
        }
        for i in itens
    ]


# --- Rota de Gravação Inline de Apontamentos Manuais ---
@app.post("/api/v1/apontamentos/manual")
def salvar_apontamento_manual(
    body: ApontamentoManualPayload,
    db: Session = Depends(database.get_db),
):
    slug = body.indicador.strip().upper()
    unidade = body.unidade.strip()

    cat = db.scalar(
        select(database.CatalogoIndicador).where(database.CatalogoIndicador.slug == slug)
    )
    if not cat:
        raise HTTPException(
            status_code=404, detail=f"Indicador '{slug}' não encontrado no catálogo."
        )
    if cat.is_calculado:
        raise HTTPException(
            status_code=403,
            detail="Este indicador é calculado automaticamente por fórmula e não aceita edição direta.",
        )

    if indicador_possui_automacao_ativa(slug, db):
        raise HTTPException(
            status_code=403,
            detail="RN02: Indicadores automatizados via BigQuery são somente leitura.",
        )

    liberado, motivo = validar_janela_rn01(body.ano, body.mes)
    if not liberado:
        raise HTTPException(status_code=403, detail=motivo)

    registro = db.scalar(
        select(database.ApontamentoManual).where(
            database.ApontamentoManual.ano == body.ano,
            database.ApontamentoManual.mes == body.mes,
            database.ApontamentoManual.unidade == unidade,
            database.ApontamentoManual.indicador == slug,
        )
    )

    if registro:
        registro.valor = body.valor
        registro.usuario = body.usuario
        registro.updated_at = datetime.now(FUSO_BRASIL)
    else:
        registro = database.ApontamentoManual(
            ano=body.ano,
            mes=body.mes,
            unidade=unidade,
            indicador=slug,
            valor=body.valor,
            usuario=body.usuario,
        )
        db.add(registro)

    db.commit()
    return {
        "status": "sucesso",
        "indicador": slug,
        "unidade": unidade,
        "ano": body.ano,
        "mes": body.mes,
        "valor": body.valor,
    }


@app.post("/api/v1/admin/sincronizar-bq")
def forcar_sincronizacao_bq():
    return sync_service.executar_sincronizacao_bigquery(
        obter_bq_client(), CUTOFF_POR_INDICADOR, CUTOFF_PADRAO
    )


# --- Rota da Matriz Completa do Dashboard ---
@app.get("/api/v1/dashboard/matriz")
def obter_matriz_dashboard(db: Session = Depends(database.get_db)):
    catalogo = db.scalars(
        select(database.CatalogoIndicador)
        .where(database.CatalogoIndicador.ativo == True)
        .order_by(database.CatalogoIndicador.ordem_exibicao.asc())
    ).all()

    registros_legado = db.scalars(select(database.IndicadorLegado)).all()
    apontamentos_manuais = db.scalars(select(database.ApontamentoManual)).all()
    registros_bq = db.scalars(select(database.IndicadorAutomacaoCache)).all()
    metas = db.scalars(select(database.MetaOperacional)).all()
    centros_cadastrados = db.scalars(
        select(database.CentroOperacional)
        .where(database.CentroOperacional.ativo == True)
        .order_by(database.CentroOperacional.centro.asc())
    ).all()

    ctrl_sync = db.scalar(
        select(database.ControleSincronizacao).where(
            database.ControleSincronizacao.chave == "BIGQUERY_DAILY"
        )
    )
    horario_bq_str = (
        ctrl_sync.ultima_execucao_sucesso.strftime("%d/%m/%Y às %H:%M")
        if ctrl_sync and ctrl_sync.ultima_execucao_sucesso
        else "Aguardando 1ª sincronização"
    )

    mapa_metas = {(m.indicador, m.ano): m.meta for m in metas}

    # Extrai a lista fixa e ordenada de unidades cadastradas em cada indicador
    unidades_validas_por_slug: dict[str, set[str]] = {}
    lista_unidades_por_slug: dict[str, list[str]] = {}
    for c in catalogo:
        try:
            lista_u = json.loads(c.unidades_padrao) if c.unidades_padrao else []
        except Exception:
            lista_u = []
        lista_unidades_por_slug[c.slug] = lista_u
        unidades_validas_por_slug[c.slug] = set(lista_u)

    dados_brutos: dict[tuple[str, str, int], dict[int, float]] = {}
    origens_por_chave: dict[tuple[str, str, int], str] = {}

    # 1. Base histórica legado
    for r in registros_legado:
        chave = (r.indicador, r.unidade, r.ano)
        dados_brutos.setdefault(chave, {})[r.mes] = r.valor
        origens_por_chave[chave] = "LEGADO"

    # 2. Apontamentos manuais (RN01/RN03)
    for ap in apontamentos_manuais:
        chave = (ap.indicador, ap.unidade, ap.ano)
        if ap.valor is None:
            if chave in dados_brutos:
                dados_brutos[chave].pop(ap.mes, None)
        else:
            dados_brutos.setdefault(chave, {})[ap.mes] = ap.valor
            origens_por_chave.setdefault(chave, "MANUAL")

    # 3. Cache automatizado do BigQuery (com normalização de nomes de centros)
    ALIASES_UNIDADES_BQ = {
        "CACHOEIRO/ES": "Cachoeiro Itapemirim/ES",
        "CACHOEIRO DE ITAPEMIRIM/ES": "Cachoeiro Itapemirim/ES",
        "RIBAS/MS": "Ribas do Rio Pardo/MS",
    }

    slugs_com_automacao = set(sync_service.MAPA_SLUG_CATALOGO.values())
    for bq in registros_bq:
        unid_norm = ALIASES_UNIDADES_BQ.get(bq.unidade.strip().upper(), bq.unidade.strip())
        validas = unidades_validas_por_slug.get(bq.indicador)
        if validas and unid_norm not in validas:
            continue
        chave = (bq.indicador, unid_norm, bq.ano)
        dados_brutos.setdefault(chave, {})[bq.mes] = bq.valor
        origens_por_chave[chave] = "BIGQUERY"
        slugs_com_automacao.add(bq.indicador)

    # 4A. Derivado: # Veículos Recebidos (média/dia) = Veículos (mês) / dias_no_mes
    pares_veiculos = [
        (
            "OPERACOES_PORTARIAS_MADEIRA_VEICULOS_RECEBIDOS_MES",
            "OPERACOES_PORTARIAS_MADEIRA_VEICULOS_RECEBIDOS_MEDIA_DIA",
        ),
        (
            "OPERACOES_PORTARIAS_INDUSTRIAIS_VEICULOS_RECEBIDOS_MES",
            "OPERACOES_PORTARIAS_INDUSTRIAIS_VEICULOS_RECEBIDOS_MEDIA_DIA",
        ),
    ]
    for slug_mes, slug_dia in pares_veiculos:
        if slug_mes in slugs_com_automacao:
            slugs_com_automacao.add(slug_dia)
        for (ind, unid, ano), meses_dict in list(dados_brutos.items()):
            if ind == slug_mes:
                for mes, val in meses_dict.items():
                    if val is not None:
                        dias_no_mes = calendar.monthrange(ano, mes)[1]
                        dados_brutos.setdefault((slug_dia, unid, ano), {})[mes] = val / dias_no_mes

    # 4B. Derivado: Horas Extras / FTE = Horas Extras (Horas) / 160
    slug_he_horas = "HC_TOTAL_HORAS_EXTRAS_HORAS"
    slug_he_fte = "HC_TOTAL_HORAS_EXTRAS_FTE"
    for (ind, unid, ano), meses_dict in list(dados_brutos.items()):
        if ind == slug_he_horas:
            dados_brutos[(slug_he_fte, unid, ano)] = {
                mes: round(val / 160.0, 6)
                for mes, val in meses_dict.items()
                if val is not None
            }

    # 4C. Derivado: Tempo Ciclo | % SGS no ciclo = (Entrada Balança + Saída e KIT) / Pátio UNF
    slug_ent = "OPERACOES_PORTARIAS_MADEIRA_TEMPO_CICLO_TEMPO_DE_ENTRADA_BALANCA_E_PESAGEM_MIN"
    slug_sai = "OPERACOES_PORTARIAS_MADEIRA_TEMPO_CICLO_TEMPO_DE_SAIDA_E_KIT_MIN"
    slug_pat = "OPERACOES_PORTARIAS_MADEIRA_TEMPO_CICLO_PATIO_UNF_MIN"
    slug_sgs = "OPERACOES_PORTARIAS_MADEIRA_TEMPO_CICLO_SGS_NO_CICLO"

    chaves_tempo = {
        (unid, ano)
        for (ind, unid, ano) in list(dados_brutos.keys())
        if ind in (slug_ent, slug_sai, slug_pat)
    }
    for unid, ano in chaves_tempo:
        m_ent = dados_brutos.get((slug_ent, unid, ano), {})
        m_sai = dados_brutos.get((slug_sai, unid, ano), {})
        m_pat = dados_brutos.get((slug_pat, unid, ano), {})
        meses_sgs: dict[int, float] = {}
        for mes in range(1, 13):
            v_ent = m_ent.get(mes)
            v_sai = m_sai.get(mes)
            v_pat = m_pat.get(mes)
            if v_ent is not None and v_sai is not None and v_pat is not None and v_pat > 0:
                meses_sgs[mes] = round((v_ent + v_sai) / v_pat, 6)
        if meses_sgs:
            dados_brutos[(slug_sgs, unid, ano)] = meses_sgs

    # 5. Contagem de comentários por linha
    contagens_coment = db.execute(
        select(
            database.ComentarioIndicador.indicador,
            database.ComentarioIndicador.unidade,
            database.ComentarioIndicador.ano,
            func.count(database.ComentarioIndicador.id),
        ).group_by(
            database.ComentarioIndicador.indicador,
            database.ComentarioIndicador.unidade,
            database.ComentarioIndicador.ano,
        )
    ).all()
    mapa_qtd_comentarios = {
        f"{ind}|{unid}|{ano}": qtd for ind, unid, ano, qtd in contagens_coment
    }

    return {
        "contagem_comentarios": mapa_qtd_comentarios,
        "ultima_atualizacao_bq": horario_bq_str,
        "centros_operacionais": [
            {
                "centro": co.centro,
                "unidade": co.unidade,
                "tipo_operacao": co.tipo_operacao,
            }
            for co in centros_cadastrados
        ],
        "catalogo": [
            {
                "titulo": c.titulo,
                "subtitulo": c.subtitulo,
                "slug": c.slug,
                "formato_dado": c.formato_dado,
                "regra_mensal": c.regra_mensal,
                "regra_anual": c.regra_anual,
                "regra_anual_subtitulo": c.regra_anual_subtitulo,
                "unidades_padrao": lista_unidades_por_slug.get(c.slug, []),
                "is_calculado": c.is_calculado,
                "premissa": c.premissa,
                "status_automacao": "AUTOMATICO" if c.slug in slugs_com_automacao else "MANUAL",
            }
            for c in catalogo
        ],
        "dados": [
            {
                "indicador": ind,
                "unidade": unid,
                "ano": ano,
                "meses": meses_dict,
                "meta": mapa_metas.get((ind, ano)),
                "origem": origens_por_chave.get((ind, unid, ano), "LEGADO"),
            }
            for (ind, unid, ano), meses_dict in dados_brutos.items()
        ],
    }

# --- Rotas de Premissas, Metas e Visualização Segura do SQL ---
@app.put("/api/v1/catalogo/{slug}/premissa")
def atualizar_premissa_indicador(
    slug: str,
    body: PremissaUpdatePayload,
    db: Session = Depends(database.get_db),
):
    perfis_autorizados = {"APROVADOR", "ADMIN", "ADMINISTRADOR"}
    if body.perfil_usuario.strip().upper() not in perfis_autorizados:
        raise HTTPException(
            status_code=403,
            detail="Apenas usuários com perfil Aprovador ou superior podem editar as premissas.",
        )

    item = db.scalar(
        select(database.CatalogoIndicador).where(
            database.CatalogoIndicador.slug == slug.strip().upper()
        )
    )
    if not item:
        raise HTTPException(status_code=404, detail="Indicador não encontrado no catálogo.")

    texto = (body.premissa or "").strip()
    item.premissa = texto if texto else None
    db.commit()
    return {"status": "sucesso", "slug": item.slug, "premissa": item.premissa}


class MetaUpdatePayload(BaseModel):
    ano: int
    unidade: str = "CONSOLIDADO"
    perfil_usuario: str  # 'LEITOR', 'EDITOR', 'USUARIO', 'APROVADOR', 'ADMIN'
    meta: Optional[float] = None


@app.put("/api/v1/metas/{slug}")
def salvar_meta_indicador(
    slug: str,
    body: MetaUpdatePayload,
    db: Session = Depends(database.get_db),
):
    perfis_autorizados = {"APROVADOR", "ADMIN", "ADMINISTRADOR", "ADMINISTRADOR MASTER"}
    if body.perfil_usuario.strip().upper() not in perfis_autorizados:
        raise HTTPException(
            status_code=403,
            detail="Apenas usuários com perfil Aprovador ou superior podem editar metas.",
        )

    slug_limpo = slug.strip().upper()
    unid_limpa = body.unidade.strip() or "CONSOLIDADO"

    # Remove a meta anterior daquele indicador/ano/unidade
    db.execute(
        delete(database.MetaOperacional).where(
            database.MetaOperacional.indicador == slug_limpo,
            database.MetaOperacional.ano == body.ano,
            database.MetaOperacional.unidade == unid_limpa,
        )
    )

    # Se enviou valor numérico, grava para os 12 meses do ano
    if body.meta is not None:
        for m in range(1, 13):
            db.add(
                database.MetaOperacional(
                    ano=body.ano,
                    mes=m,
                    unidade=unid_limpa,
                    indicador=slug_limpo,
                    meta=body.meta,
                    usuario_cadastro=body.perfil_usuario.strip().upper(),
                )
            )

    db.commit()
    return {"status": "sucesso", "indicador": slug_limpo, "ano": body.ano, "meta": body.meta}


@app.get("/api/v1/catalogo/{slug}/sql")
def obter_sql_indicador(slug: str, db: Session = Depends(database.get_db)):
    """Localiza o .sql oficial e injeta os parâmetros reais (datas, centros e expurgos) prontos para rodar no GCP."""
    if not QUERIES_DIR.exists():
        raise HTTPException(status_code=404, detail="Pasta backend/queries não encontrada no servidor.")

    slug_upper = slug.strip().upper()
    mapa_catalogo = getattr(sync_service, "MAPA_SLUG_CATALOGO", {})
    mapa_inverso = {v.upper(): k.lower() for k, v in mapa_catalogo.items()}

    nota_derivada = ""
    if "VEICULOS_RECEBIDOS_MEDIA_DIA" in slug_upper:
        candidato = mapa_inverso.get(
            "OPERACOES_PORTARIAS_INDUSTRIAIS_VEICULOS_RECEBIDOS_MES",
            "portaria_industrial_total_veiculos",
        )
        nota_derivada = (
            "-- NOTA DE CÁLCULO (MÉDIA/DIA):\n"
            "-- O ATLAS divide automaticamente o volume mensal retornado abaixo pela quantidade\n"
            "-- exata de dias calendário de cada mês (28, 29, 30 ou 31 dias).\n\n"
        )
    elif "PORTARIA" in slug_upper and "VEICULO" in slug_upper:
        candidato = mapa_inverso.get(slug_upper, "portaria_industrial_total_veiculos")
    else:
        candidato = mapa_inverso.get(slug_upper, slug_upper.lower())

    todos_sqls = list(QUERIES_DIR.rglob("*.sql"))
    arquivo_alvo = next(
        (p for p in todos_sqls if p.stem.lower() == candidato.lower()),
        None,
    )
    if not arquivo_alvo and "PORTARIA" in slug_upper:
        arquivo_alvo = next(
            (p for p in todos_sqls if "portaria" in p.stem.lower()),
            None,
        )

    if not arquivo_alvo:
        raise HTTPException(status_code=404, detail=f"Arquivo SQL não encontrado para {slug_upper}.")

    sql_bruto = arquivo_alvo.read_text(encoding="utf-8")

    # Puxa os centros, expurgos e data de corte reais cadastrados para gerar um SQL pronto para execução no BigQuery
    centros_ativos = list(
        db.scalars(
            select(database.CentroOperacional.centro).where(database.CentroOperacional.ativo == True)
        ).all()
    ) or CENTROS_PADRAO

    expurgos_ativos = list(
        db.scalars(
            select(database.ExpurgoLocalDescarga.local_descarga).where(
                database.ExpurgoLocalDescarga.ativo == True
            )
        ).all()
    ) or EXPURGOS_PADRAO

    chave_cutoff = arquivo_alvo.stem.upper()
    data_corte_real = CUTOFF_POR_INDICADOR.get(chave_cutoff, CUTOFF_PADRAO).isoformat()

    def fmt_array_sql(itens: list[str]) -> str:
        escapados = [s.replace("'", "\\'") for s in itens]
        return "[" + ", ".join(f"'{s}'" for s in escapados) + "]"

    substituicoes = {
        r"@data_corte\b": f"DATE '{data_corte_real}'",
        r"@cutoff_date\b": f"DATE '{data_corte_real}'",
        r"@data_inicio\b": f"DATE '{data_corte_real}'",
        r"@start_date\b": f"DATE '{data_corte_real}'",
        r"@data_fim\b": "CURRENT_DATE()",
        r"@end_date\b": "CURRENT_DATE()",
        r"@centros_validos\b": fmt_array_sql(centros_ativos),
        r"@locais_expurgo\b": fmt_array_sql(expurgos_ativos),
    }

    sql_pronto_gcp = sql_bruto
    for padrao, valor_pronto in substituicoes.items():
        sql_pronto_gcp = re.sub(padrao, valor_pronto, sql_pronto_gcp, flags=re.IGNORECASE)

    cabecalho_explicativo = (
        f"-- =============================================================================\n"
        f"-- CONSULTA PRONTA PARA TESTE NO GOOGLE BIGQUERY ({arquivo_alvo.name})\n"
        f"-- Parâmetros (@data_corte, @centros_validos, @locais_expurgo) já preenchidos!\n"
        f"-- Basta copiar e clicar em 'Executar' no console do GCP.\n"
        f"-- =============================================================================\n\n"
    )

    return {
        "slug": slug_upper,
        "nome_query": arquivo_alvo.stem.lower(),
        "sql": cabecalho_explicativo + nota_derivada + sql_pronto_gcp,
    }


# --- Rotas de Comentários ---
@app.get("/api/v1/comentarios")
def listar_comentarios(
    indicador: str = Query(...),
    unidade: str = Query(...),
    ano: int = Query(...),
    db: Session = Depends(database.get_db),
):
    itens = db.scalars(
        select(database.ComentarioIndicador)
        .where(
            database.ComentarioIndicador.indicador == indicador.strip().upper(),
            database.ComentarioIndicador.unidade == unidade.strip(),
            database.ComentarioIndicador.ano == ano,
        )
        .order_by(
            database.ComentarioIndicador.is_legado.desc(),
            database.ComentarioIndicador.id.asc(),
        )
    ).all()

    return [
        {
            "id": c.id,
            "ano": c.ano,
            "indicador": c.indicador,
            "unidade": c.unidade,
            "usuario": "Legado" if c.is_legado else c.usuario,
            "mensagem": c.mensagem,
            "is_legado": c.is_legado,
            "created_at": c.created_at.strftime("%d/%m/%Y %H:%M") if c.created_at else "",
        }
        for c in itens
    ]


@app.post("/api/v1/comentarios")
def criar_comentario(
    body: ComentarioCreatePayload,
    db: Session = Depends(database.get_db),
):
    texto = body.mensagem.strip()
    if not texto:
        raise HTTPException(status_code=400, detail="A mensagem não pode estar vazia.")

    novo = database.ComentarioIndicador(
        ano=body.ano,
        indicador=body.indicador.strip().upper(),
        unidade=body.unidade.strip(),
        usuario=body.usuario.strip(),
        mensagem=texto,
        is_legado=False,
    )
    db.add(novo)
    db.commit()
    db.refresh(novo)
    return {
        "id": novo.id,
        "ano": novo.ano,
        "indicador": novo.indicador,
        "unidade": novo.unidade,
        "usuario": novo.usuario,
        "mensagem": novo.mensagem,
        "is_legado": novo.is_legado,
    }


@app.put("/api/v1/comentarios/{comentario_id}")
def editar_comentario(
    comentario_id: int,
    body: ComentarioUpdatePayload,
    db: Session = Depends(database.get_db),
):
    item = db.get(database.ComentarioIndicador, comentario_id)
    if not item:
        raise HTTPException(status_code=404, detail="Comentário não encontrado.")
    if item.is_legado:
        raise HTTPException(status_code=403, detail="Comentários do sistema legado são bloqueados para edição.")
    if item.usuario.strip().lower() != body.usuario_solicitante.strip().lower():
        raise HTTPException(status_code=403, detail="Você só pode editar comentários inseridos por você.")

    texto = body.mensagem.strip()
    if not texto:
        raise HTTPException(status_code=400, detail="A mensagem não pode estar vazia.")

    item.mensagem = texto
    item.updated_at = datetime.now(FUSO_BRASIL)
    db.commit()
    return {"status": "sucesso", "id": item.id, "mensagem": item.mensagem}


@app.delete("/api/v1/comentarios/{comentario_id}")
def excluir_comentario(
    comentario_id: int,
    usuario_solicitante: str = Query(...),
    db: Session = Depends(database.get_db),
):
    item = db.get(database.ComentarioIndicador, comentario_id)
    if not item:
        raise HTTPException(status_code=404, detail="Comentário não encontrado.")
    if item.is_legado:
        raise HTTPException(status_code=403, detail="Comentários do sistema legado não podem ser excluídos.")
    if item.usuario.strip().lower() != usuario_solicitante.strip().lower():
        raise HTTPException(status_code=403, detail="Você só pode excluir comentários inseridos por você.")

    db.delete(item)
    db.commit()
    return {"status": "excluido", "id": comentario_id}


@app.post("/api/v1/observacoes/salvar")
def salvar_observacao(dados: ObservacaoSchema, db: Session = Depends(database.get_db)):
    obs = db.scalar(
        select(database.ObservacaoViagem).where(
            database.ObservacaoViagem.identificador_registro == dados.identificador_registro
        )
    )
    if not obs:
        obs = database.ObservacaoViagem(identificador_registro=dados.identificador_registro)
        db.add(obs)
    obs.status_operacional = dados.status_operacional
    obs.observacao = dados.observacao
    obs.usuario_ult_alteracao = dados.usuario
    db.commit()
    return {"status": "sucesso", "identificador": dados.identificador_registro}
