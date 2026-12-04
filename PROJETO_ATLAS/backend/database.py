from datetime import datetime, date
from typing import Optional
from sqlalchemy import (
    create_engine,
    Integer,
    Float,
    String,
    DateTime,
    Date,
    Boolean,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

DATABASE_URL = "sqlite:///./observacoes_operacionais.db"
engine = create_engine(DATABASE_URL, connect_args={"check_same_thread": False})
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


class Base(DeclarativeBase):
    pass


class ObservacaoViagem(Base):
    __tablename__ = "observacoes_operacionais"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    identificador_registro: Mapped[str] = mapped_column(String, unique=True, index=True)
    status_operacional: Mapped[str] = mapped_column(String)
    observacao: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    usuario_ult_alteracao: Mapped[Optional[str]] = mapped_column(String, default="Sistema/Operador")
    data_ult_alteracao: Mapped[datetime] = mapped_column(
        DateTime, server_default=func.now(), onupdate=func.now()
    )


class IndicadorLegado(Base):
    """Armazena o histórico congelado antes da data de corte (Cutoff Date)"""
    __tablename__ = "indicador_legado"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ano: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    mes: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    centro: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    unidade: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    indicador: Mapped[str] = mapped_column(String(150), nullable=False, index=True)
    valor: Mapped[float] = mapped_column(Float, nullable=False)
    numerador: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    denominador: Mapped[Optional[float]] = mapped_column(Float, nullable=True)

    __table_args__ = (
        UniqueConstraint("ano", "mes", "unidade", "indicador", name="uq_legado_ano_mes_unidade_ind"),
    )


class MetaOperacional(Base):
    """Metas cadastradas pelo operador na interface"""
    __tablename__ = "metas_operacionais"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ano: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    mes: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    unidade: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    indicador: Mapped[str] = mapped_column(String(150), nullable=False, index=True)
    meta: Mapped[float] = mapped_column(Float, nullable=False)
    usuario_cadastro: Mapped[str] = mapped_column(String, default="operador.suzano")
    data_cadastro: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    __table_args__ = (
        UniqueConstraint("ano", "mes", "unidade", "indicador", name="uq_meta_ano_mes_unidade_ind"),
    )


class CentroOperacional(Base):
    """Mapeamento dinâmico de Centros SAP para Unidades e Negócios"""
    __tablename__ = "centros_operacionais"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    centro: Mapped[str] = mapped_column(String(10), unique=True, index=True)
    codigo: Mapped[str] = mapped_column(String(50))
    unidade: Mapped[str] = mapped_column(String(50), index=True)
    tipo_operacao: Mapped[str] = mapped_column(String(20))
    ativo: Mapped[bool] = mapped_column(Boolean, default=True)


class ExpurgoLocalDescarga(Base):
    """Regras de expurgo de locais de descarga com vigência temporal"""
    __tablename__ = "expurgos_locais_descarga"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    centro: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    local_descarga: Mapped[str] = mapped_column(String(120), index=True)
    data_inicio_vigencia: Mapped[date] = mapped_column(Date)
    ativo: Mapped[bool] = mapped_column(Boolean, default=True)


class ParametroDesvioPeso(Base):
    """Tolerâncias de desvio de peso por material e centro"""
    __tablename__ = "parametros_desvio_peso"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    centro: Mapped[Optional[str]] = mapped_column(String(10), nullable=True)
    material: Mapped[str] = mapped_column(String(100), index=True)
    indice_tolerancia_pct: Mapped[float] = mapped_column(Float)
    data_inicio_vigencia: Mapped[date] = mapped_column(Date)
    ativo: Mapped[bool] = mapped_column(Boolean, default=True)


class CatalogoIndicador(Base):
    """Metadados, estrutura fixa de centros e regras de cálculo de cada indicador"""
    __tablename__ = "catalogo_indicadores"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    titulo: Mapped[str] = mapped_column(String(100), index=True)
    subtitulo: Mapped[str] = mapped_column(String(150), index=True)
    slug: Mapped[str] = mapped_column(String(150), unique=True, index=True)
    formato_dado: Mapped[str] = mapped_column(String(20))                # 'HORA', 'PERCENTUAL', 'INTEIRO', 'DECIMAL'
    regra_mensal: Mapped[str] = mapped_column(String(30), default="SOMA") # 'SOMA' ou 'MEDIA' (Centros -> Subtítulo no mês)
    regra_anual: Mapped[str] = mapped_column(String(30))                 # 'SOMA', 'MEDIA', 'ULTIMO_MES' (Meses -> Ano da Unidade)
    regra_anual_subtitulo: Mapped[str] = mapped_column(String(30), default="SOMA_UNIDADES") # 'SOMA_UNIDADES', 'MEDIA_UNIDADES', 'SOMA_MESES', 'MEDIA_MESES'
    unidades_padrao: Mapped[Optional[str]] = mapped_column(String(3000), nullable=True)     # JSON com a lista ordenada de todos os centros do bloco
    is_calculado: Mapped[bool] = mapped_column(Boolean, default=False)
    premissa: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    ordem_exibicao: Mapped[int] = mapped_column(Integer, default=0)
    ativo: Mapped[bool] = mapped_column(Boolean, default=True)


class IndicadorAutomacaoCache(Base):
    """Armazena os resultados pré-processados do BigQuery (atualizados às 07h00)"""
    __tablename__ = "indicador_automacao_cache"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ano: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    mes: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    centro: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    unidade: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    indicador: Mapped[str] = mapped_column(String(150), nullable=False, index=True)
    valor: Mapped[float] = mapped_column(Float, nullable=False)
    numerador: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    denominador: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, server_default=func.now(), onupdate=func.now()
    )

    __table_args__ = (
        UniqueConstraint("ano", "mes", "unidade", "indicador", name="uq_cache_bq_ano_mes_unid_ind"),
    )


class ControleSincronizacao(Base):
    """Registra o horário exato da última sincronização bem-sucedida com o BigQuery"""
    __tablename__ = "controle_sincronizacao"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    chave: Mapped[str] = mapped_column(String(50), unique=True, index=True)
    ultima_execucao_sucesso: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    ultimo_status: Mapped[str] = mapped_column(String(30), default="PENDENTE")
    mensagem_detalhe: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    qtd_registros: Mapped[int] = mapped_column(Integer, default=0)

class ApontamentoManual(Base):
    """Armazena os apontamentos manuais salvos pelos usuários dentro da janela RN01 (30 + 7 dias)"""
    __tablename__ = "apontamentos_manuais"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ano: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    mes: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    unidade: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    indicador: Mapped[str] = mapped_column(String(150), nullable=False, index=True)
    valor: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    usuario: Mapped[str] = mapped_column(String(80), default="operador.suzano")
    updated_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now(), onupdate=func.now())

    __table_args__ = (
        UniqueConstraint("ano", "mes", "unidade", "indicador", name="uq_apontamento_manual_competencia"),
    )

class ComentarioIndicador(Base):
    """Histórico de comentários por linha da matriz (Subtítulo CONSOLIDADO ou Unidade específica)"""
    __tablename__ = "comentarios_indicadores"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ano: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    indicador: Mapped[str] = mapped_column(String(150), nullable=False, index=True)
    unidade: Mapped[str] = mapped_column(String(80), nullable=False, index=True)  # 'CONSOLIDADO' ou ex: 'Ribas do Rio Pardo/MS'
    usuario: Mapped[str] = mapped_column(String(80), nullable=False)              # 'Legado' ou nome do operador
    mensagem: Mapped[str] = mapped_column(String(1000), nullable=False)
    is_legado: Mapped[bool] = mapped_column(Boolean, default=False)               # True = bloqueado para edição/exclusão
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now(), onupdate=func.now())

def init_db():
    Base.metadata.create_all(bind=engine)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
