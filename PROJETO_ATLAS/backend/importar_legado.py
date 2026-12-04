import datetime
import json
import re
import unicodedata
from pathlib import Path
from typing import Optional
import openpyxl
from sqlalchemy import delete
import database

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data_legado"

ARQUIVOS_LEGADO = [
    (2025, DATA_DIR / "Painel Full 2025.xlsx"),
    (2026, DATA_DIR / "Painel Full 2026.xlsx"),
]

# Lista atualizada (Tempo Ciclo | % SGS no ciclo e % Indisponibilidade Balança liberados)
INDICADORES_REMOVIDOS = {
    "# AUDITORIAS PENDENTES",
    "% AUTOMAÇÃO | PORTARIAS AUTOMATIZADAS (OUT)",
    "COMPLIANCE | # DE ESTORNOS DE MOVIMENTOS FINALIZADOS",
    "COMPLIANCE | # CANCELAMENTO DE NOTA FISCAL EMITIDA",
    "% MATURIDADE BALANÇAS BRASIL (NEW)",
    "NF PENDENTE SEM CP +30 DIAS (TT NFS)",
    "NF PENDENTE SEM CP +30 DIAS (R$ NFS)",
    "NÚMERO DE CONTROLE DE PORTARIAS SEM DT",
    "% CP CONTINGENCIAL (% DE NF SEM AR)",
    "CALENDÁRIO MANUTENÇÃO PREVENTIVA",
    "NPS (SUPORTE OPERAÇÕES)",
}

# Unidades fecham o ano pelo último mês preenchido
INDICADORES_ULTIMO_MES = {
    "HC PRÓPRIOS",
    "HC 3ºS (FIXOS)",
    "HC 3ºS (TEMPORÁRIOS)",
    "HC (ESTAGIÁRIOS)",
}

# Subtítulos filhos calculados dinamicamente pela plataforma (RN02 - bloqueados para edição manual)
INDICADORES_CALCULADOS = {
    "HORAS EXTRAS / FTE",
    "% TAXA DE SAÍDA",
    "# VEÍCULOS RECEBIDOS (MÉDIA/DIA)",
    "TEMPO CICLO | % SGS NO CICLO",
}


def gerar_slug(texto: str) -> str:
    nfkd = unicodedata.normalize("NFKD", texto)
    sem_acento = "".join([c for c in nfkd if not unicodedata.combining(c)])
    limpo = re.sub(r"[^a-zA-Z0-9]+", "_", sem_acento).strip("_").upper()
    return limpo[:140]


def detectar_formato(num_fmt: Optional[str], subtitulo: str) -> str:
    fmt = (num_fmt or "").lower()
    sub = subtitulo.lower()
    # Cobre formatos de hora e duração ([h]:mm:ss, [hh]:mm:ss, hh:mm:ss)
    if (
        "h]:mm" in fmt
        or "hh:mm" in fmt
        or "h:mm" in fmt
        or "(hora)" in sub
        or "(min)" in sub
        or "(minutos)" in sub
        or "tempo de viagem" in sub
    ):
        return "HORA"
    if "%" in fmt or "%" in sub:
        return "PERCENTUAL"
    if "0.00" in fmt or "fte" in sub or "cem" in sub or "vmi" in sub:
        return "DECIMAL"
    return "INTEIRO"


def converter_valor_celula(val, formato_dado: str = "INTEIRO") -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None

    # 1. Duração nativa do Excel / Google Sheets ([h]:mm:ss -> datetime.timedelta)
    if isinstance(val, datetime.timedelta):
        return round(val.total_seconds() / 3600.0, 6)

    # 2. Objeto datetime (corrige o bug de ano bissexto 1900 do Excel antes de 01/03/1900)
    if isinstance(val, datetime.datetime):
        if val.year == 1899 and val.month == 12 and val.day == 30:
            segundos = val.hour * 3600 + val.minute * 60 + val.second + (val.microsecond / 1e6)
            return round(segundos / 3600.0, 6)
        base_excel = (
            datetime.datetime(1899, 12, 31)
            if val < datetime.datetime(1900, 3, 1)
            else datetime.datetime(1899, 12, 30)
        )
        delta = val - base_excel
        return round(delta.total_seconds() / 3600.0, 6)

    # 3. Objeto time (< 24h)
    if isinstance(val, datetime.time):
        horas = val.hour + (val.minute / 60.0) + (val.second / 3600.0) + (val.microsecond / 3.6e9)
        return round(horas, 6)

    # 4. Strings (textos, durações "HH:MM:SS" ou números formatados)
    if isinstance(val, str):
        v = val.strip().upper()
        if v in ("", "-", "N/A", "N/C", "#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "ATUALIZAR"):
            return None
        if v == "ZERO":
            return 0.0
        if formato_dado == "HORA" and ":" in v:
            partes = v.split(":")
            try:
                sinal = -1.0 if partes[0].strip().startswith("-") else 1.0
                h = abs(float(partes[0]))
                m = float(partes[1]) if len(partes) > 1 else 0.0
                s = float(partes[2].replace(",", ".")) if len(partes) > 2 else 0.0
                return round(sinal * (h + m / 60.0 + s / 3600.0), 6)
            except ValueError:
                return None

        tem_pct = "%" in v
        v = v.replace("%", "").strip()
        if "," in v:
            v = v.replace(".", "").replace(",", ".")
        elif formato_dado == "INTEIRO" and re.match(r"^-?\d{1,3}(\.\d{3})+$", v):
            v = v.replace(".", "")
        try:
            num = float(v)
            if tem_pct and formato_dado == "PERCENTUAL":
                return num / 100.0
            return num
        except ValueError:
            return None

    # 5. Números puros (no Excel, células numéricas em colunas de HORA representam fração de 24h)
    if isinstance(val, (int, float)):
        num = float(val)
        if formato_dado == "HORA":
            return round(num * 24.0, 6)
        return num

    return None


def detectar_regras_calculo(
    subtitulo: str,
    formula_sub_e: str,
    formula_sub_h: str,
    formula_unit_e: str,
    sem_filhos: bool,
) -> tuple[str, str, str]:
    """Retorna (regra_mensal, regra_anual_unidade, regra_anual_subtitulo)."""
    sub_up = subtitulo.strip().upper()
    f_sub_e = (formula_sub_e or "").upper().replace(" ", "")
    f_sub_h = (formula_sub_h or "").upper().replace(" ", "")
    f_unit_e = (formula_unit_e or "").upper().replace(" ", "")

    # 1. Regra Mensal (Vertical: Centros -> Subtítulo em cada mês)
    if sub_up == "% TAXA DE SAÍDA":
        regra_mensal = "MEDIA"
    elif "AVERAGE(" in f_sub_h:
        regra_mensal = "MEDIA"
    else:
        regra_mensal = "SOMA"

    # 2. Regra Anual da Unidade (Horizontal: JAN..DEZ -> Coluna do Ano da Unidade)
    if sub_up in INDICADORES_ULTIMO_MES:
        regra_anual = "ULTIMO_MES"
    elif sub_up == "UNI | VOLUME PRODUZIDO (TON)":
        regra_anual = "SOMA_DIV_1000"
    elif sub_up == "HORAS EXTRAS / FTE":
        regra_anual = "SOMA"
    elif sub_up in ("% ABSENTEÍSMO", "% TAXA DE SAÍDA", "# VEÍCULOS RECEBIDOS (MÉDIA/DIA)"):
        regra_anual = "MEDIA"
    elif sem_filhos:
        regra_anual = "SOMA" if "SUM(" in f_sub_e else "MEDIA"
    elif "SUM(" in f_unit_e and "/1000" in f_unit_e:
        regra_anual = "SOMA_DIV_1000"
    elif "SUM(" in f_unit_e:
        regra_anual = "SOMA"
    elif "AVERAGE(" in f_unit_e:
        regra_anual = "MEDIA"
    else:
        regra_anual = "SOMA" if "SUM(" in f_sub_e else "MEDIA"

    # 3. Regra Anual do Subtítulo (Coluna 2025 / 2026 na linha azul-claro do Subtítulo)
    if sem_filhos:
        regra_anual_sub = "SOMA_MESES" if regra_anual == "SOMA" else "MEDIA_MESES"
    elif sub_up == "% ABSENTEÍSMO":
        regra_anual_sub = "SOMA_UNIDADES"
    elif sub_up == "% TAXA DE SAÍDA":
        regra_anual_sub = "MEDIA_UNIDADES"
    elif sub_up in (
        "HORAS EXTRAS / FTE",
        "# VEÍCULOS RECEBIDOS (MÉDIA/DIA)",
        "UNI | VOLUME PRODUZIDO (TON)",
    ):
        regra_anual_sub = "SOMA_UNIDADES"
    elif re.search(r"AVERAGE\([A-Z]+\d+:[A-Z]+\d+\)", f_sub_e):
        if re.search(r"AVERAGE\([H-S]\d+:[H-S]\d+\)", f_sub_e):
            regra_anual_sub = "MEDIA_MESES"
        else:
            regra_anual_sub = "MEDIA_UNIDADES"
    elif re.search(r"SUM\([H-S]\d+:[H-S]\d+\)", f_sub_e):
        regra_anual_sub = "SOMA_MESES"
    elif "SUM(" in f_sub_e:
        regra_anual_sub = "SOMA_UNIDADES"
    else:
        regra_anual_sub = "MEDIA_UNIDADES"

    return regra_mensal, regra_anual, regra_anual_sub


def extrair_unidade_e_tag(nome_bruto: str) -> tuple[str, Optional[str]]:
    nome = nome_bruto.strip()
    tag = None
    match = re.search(r"\((SAPET|LOGMETER)\)", nome, flags=re.IGNORECASE)
    if match:
        tag = match.group(1).upper()
        nome = re.sub(r"\s*\((SAPET|LOGMETER)\)", "", nome, flags=re.IGNORECASE).strip()
    return nome, tag


def executar_etl():
    # Recria apenas a tabela de catálogo para garantir as novas colunas no SQLite sem perder apontamentos/comentários
    database.CatalogoIndicador.__table__.drop(database.engine, checkfirst=True)
    database.init_db()
    db = database.SessionLocal()

    try:
        db.execute(delete(database.IndicadorLegado))
        db.execute(delete(database.CatalogoIndicador))
        db.execute(delete(database.MetaOperacional))

        catalogo_registrado: dict[str, database.CatalogoIndicador] = {}
        unidades_por_slug: dict[str, list[str]] = {}
        total_registros = 0
        total_metas = 0
        ordem = 1

        for ano_planilha, caminho_xlsx in ARQUIVOS_LEGADO:
            if not caminho_xlsx.exists():
                raise FileNotFoundError(f"Arquivo não encontrado: {caminho_xlsx}")

            print(f"Lendo {caminho_xlsx.name} (Ano {ano_planilha})...")
            wb_val = openpyxl.load_workbook(caminho_xlsx, data_only=True)
            wb_frm = openpyxl.load_workbook(caminho_xlsx, data_only=False)
            sheet_name = wb_val.sheetnames[0]
            ws_v = wb_val[sheet_name]
            ws_f = wb_frm[sheet_name]

            titulo_atual = ""
            subtitulo_atual = ""
            slug_atual = ""
            ignorar_bloco = False

            for r in range(7, ws_v.max_row + 1):
                b_val = ws_v.cell(r, 2).value
                if b_val is None or str(b_val).strip() == "":
                    continue

                nome_linha = str(b_val).strip()
                fill_color = ws_f.cell(r, 2).fill.start_color.rgb if ws_f.cell(r, 2).fill else None

                # 1. Linha de Título (Azul Escuro #002060)
                if fill_color == "FF002060":
                    titulo_atual = nome_linha
                    subtitulo_atual = ""
                    slug_atual = ""
                    ignorar_bloco = False
                    continue

                # 2. Linha de Subtítulo / Indicador (Azul Claro #B4C6E7)
                if fill_color == "FFB4C6E7":
                    subtitulo_atual = nome_linha
                    if subtitulo_atual.upper() in INDICADORES_REMOVIDOS:
                        ignorar_bloco = True
                        slug_atual = ""
                        continue
                    ignorar_bloco = False

                    chave_cat = f"{titulo_atual} | {subtitulo_atual}"
                    slug_atual = gerar_slug(chave_cat)

                    prox_fill = (
                        ws_f.cell(r + 1, 2).fill.start_color.rgb
                        if (r + 1 <= ws_f.max_row and ws_f.cell(r + 1, 2).fill)
                        else None
                    )
                    prox_val = ws_v.cell(r + 1, 2).value if r + 1 <= ws_v.max_row else None
                    sem_filhos = (prox_val is None) or (prox_fill in ("FF002060", "FFB4C6E7"))

                    num_fmt = ws_f.cell(r, 8).number_format
                    formato_dado = detectar_formato(num_fmt, subtitulo_atual)
                    formula_sub_e = str(ws_f.cell(r, 5).value or "")
                    formula_sub_h = str(ws_f.cell(r, 8).value or "")
                    formula_unit_e = str(ws_f.cell(r + 1, 5).value or "") if not sem_filhos else ""
                    premissa = ws_v.cell(r, 22).value

                    regra_mensal, regra_anual, regra_anual_sub = detectar_regras_calculo(
                        subtitulo_atual,
                        formula_sub_e,
                        formula_sub_h,
                        formula_unit_e,
                        sem_filhos,
                    )

                    if slug_atual not in catalogo_registrado:
                        cat = database.CatalogoIndicador(
                            titulo=titulo_atual,
                            subtitulo=subtitulo_atual,
                            slug=slug_atual,
                            formato_dado=formato_dado,
                            regra_mensal=regra_mensal,
                            regra_anual=regra_anual,
                            regra_anual_subtitulo=regra_anual_sub,
                            unidades_padrao="[]",
                            is_calculado=(subtitulo_atual.strip().upper() in INDICADORES_CALCULADOS),
                            premissa=str(premissa).strip() if premissa else None,
                            ordem_exibicao=ordem,
                            ativo=True,
                        )
                        db.add(cat)
                        catalogo_registrado[slug_atual] = cat
                        unidades_por_slug[slug_atual] = []
                        ordem += 1
                    else:
                        # Atualiza com as fórmulas/premissas mais recentes da planilha de 2026
                        cat_existente = catalogo_registrado[slug_atual]
                        cat_existente.formato_dado = formato_dado
                        cat_existente.regra_mensal = regra_mensal
                        cat_existente.regra_anual = regra_anual
                        cat_existente.regra_anual_subtitulo = regra_anual_sub
                        if premissa and str(premissa).strip():
                            cat_existente.premissa = str(premissa).strip()

                    # Meta Operacional (Coluna U = 21)
                    meta_val = converter_valor_celula(ws_v.cell(r, 21).value, formato_dado)
                    if meta_val is not None:
                        # Sanitiza metas percentuais digitadas como inteiro (ex: 10.0 em vez de 0.10)
                        if formato_dado == "PERCENTUAL" and meta_val > 1.5:
                            meta_val = round(meta_val / 100.0, 6)
                        for m in range(1, 13):
                            db.add(database.MetaOperacional(
                                ano=ano_planilha,
                                mes=m,
                                unidade="CONSOLIDADO",
                                indicador=slug_atual,
                                meta=meta_val,
                            ))
                            total_metas += 1

                    if sem_filhos:
                        for idx_m, col_m in enumerate(range(8, 20), start=1):
                            val = converter_valor_celula(ws_v.cell(r, col_m).value, formato_dado)
                            if val is not None:
                                db.add(database.IndicadorLegado(
                                    ano=ano_planilha,
                                    mes=idx_m,
                                    centro=None,
                                    unidade="CONSOLIDADO",
                                    indicador=slug_atual,
                                    valor=val,
                                ))
                                total_registros += 1
                    continue

                # 3. Linha de Unidade / Centro (Filho — inclusive 'UNF SP' e linhas vazias)
                if ignorar_bloco or not subtitulo_atual or not slug_atual:
                    continue

                unidade_limpa, tag_sistema = extrair_unidade_e_tag(nome_linha)
                unidade_chave = f"{unidade_limpa} [{tag_sistema}]" if tag_sistema else unidade_limpa

                # Registra sempre o centro na estrutura fixa do subtítulo (mesmo se os 12 meses forem vazios)
                if unidade_chave not in unidades_por_slug[slug_atual]:
                    unidades_por_slug[slug_atual].append(unidade_chave)

                formato_atual = catalogo_registrado[slug_atual].formato_dado
                preencher_nulo_com_zero = (
                    ano_planilha == 2025
                    and subtitulo_atual.strip().upper() == "% AUTOMAÇÃO | PORTARIAS AUTOMATIZADAS (IN)"
                )

                for idx_m, col_m in enumerate(range(8, 20), start=1):
                    val = converter_valor_celula(ws_v.cell(r, col_m).value, formato_atual)
                    if val is None and preencher_nulo_com_zero:
                        val = 0.0
                    if val is not None:
                        db.add(database.IndicadorLegado(
                            ano=ano_planilha,
                            mes=idx_m,
                            centro=tag_sistema,
                            unidade=unidade_chave,
                            indicador=slug_atual,
                            valor=val,
                        ))
                        total_registros += 1

        # Persiste a lista ordenada de centros em cada subtítulo do catálogo
        for slug, lista_unidades in unidades_por_slug.items():
            catalogo_registrado[slug].unidades_padrao = json.dumps(lista_unidades, ensure_ascii=False)

        db.commit()
        print("\n=== IMPORTAÇÃO CONCLUÍDA COM SUCESSO ===")
        print(f"Indicadores catalogados: {len(catalogo_registrado)}")
        print(f"Registros históricos gravados (Mês x Unidade): {total_registros}")
        print(f"Metas registradas: {total_metas}")

    except Exception as e:
        db.rollback()
        print(f"\n[ERRO CRÍTICO] Importação abortada e banco revertido (Rollback): {e}")
        raise
    finally:
        db.close()


if __name__ == "__main__":
    executar_etl()
