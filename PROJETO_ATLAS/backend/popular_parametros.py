from datetime import date
from sqlalchemy import select
import database

# 1. Inicializa e cria fisicamente as tabelas no SQLite
database.init_db()
db = database.SessionLocal()

# 2. Centros Operacionais
centros_iniciais = [
    {"centro": "6300", "codigo": "aracruz_industrial", "unidade": "ARACRUZ", "tipo_operacao": "INDUSTRIAL"},
    {"centro": "6303", "codigo": "aracruz_florestal", "unidade": "ARACRUZ", "tipo_operacao": "FLORESTAL"},
    {"centro": "2283", "codigo": "belem_industrial", "unidade": "BELEM", "tipo_operacao": "INDUSTRIAL"},  
    {"centro": "1064", "codigo": "cachoeiro_industrial", "unidade": "CACHOEIRO", "tipo_operacao": "INDUSTRIAL"},  
    {"centro": "1301", "codigo": "imperatriz_industrial", "unidade": "IMPERATRIZ", "tipo_operacao": "INDUSTRIAL"},  
    {"centro": "1240", "codigo": "itapetininga_industrial", "unidade": "ITAPETININGA", "tipo_operacao": "INDUSTRIAL"},  
    {"centro": "6100", "codigo": "jacarei_industrial", "unidade": "JACAREI", "tipo_operacao": "INDUSTRIAL"},  
    {"centro": "5400", "codigo": "limeira_industrial", "unidade": "LIMEIRA", "tipo_operacao": "INDUSTRIAL"},  
    {"centro": "2282", "codigo": "maracanau_florestal", "unidade": "MARACANAU", "tipo_operacao": "INDUSTRIAL"},  
    {"centro": "6878", "codigo": "ribas_rio_pardo_florestal", "unidade": "RIBAS DO RIO PARDO", "tipo_operacao": "FLORESTAL"},  
    {"centro": "2298", "codigo": "ribas_rio_pardo_industrial", "unidade": "RIBAS DO RIO PARDO", "tipo_operacao": "INDUSTRIAL"},
    {"centro": "1102", "codigo": "rio_verde_industrial", "unidade": "RIO VERDE", "tipo_operacao": "INDUSTRIAL"},  
    {"centro": "1101", "codigo": "suzano_sp_industrial", "unidade": "SUZANO SP", "tipo_operacao": "INDUSTRIAL"},  
    {"centro": "6800", "codigo": "tres_lagoas_industrial", "unidade": "TRES LAGOAS", "tipo_operacao": "INDUSTRIAL"},
    {"centro": "6810", "codigo": "tres_lagoas_florestal", "unidade": "TRES LAGOAS", "tipo_operacao": "FLORESTAL"},
    {"centro": "6811", "codigo": "tres_lagoas_florestal", "unidade": "TRES LAGOAS", "tipo_operacao": "FLORESTAL"},
    {"centro": "1110", "codigo": "mogi_das_cruzes_industrial", "unidade": "MOGI DAS CRUZES", "tipo_operacao": "INDUSTRIAL"},
    {"centro": "2100", "codigo": "mucuri_industrial", "unidade": "MUCURI", "tipo_operacao": "INDUSTRIAL"},  
]

for c in centros_iniciais:
    # Usando o select diretamente importado da sqlalchemy
    stmt = select(database.CentroOperacional).where(database.CentroOperacional.centro == c["centro"])
    if not db.scalar(stmt):
        db.add(database.CentroOperacional(**c))

# 3. Locais de Expurgo
expurgos_iniciais = [
    '14 Virtual CDR', '20 CD AMERICANA', '22 CD AMERICANA CTR',
    '80 Suzanlog - Totem', '33 CDR SZ EXPEDIÇÃO', '82 Suzanlog - DSU1',
    '81 Triangulo', '86 Coopercarga', '41 Recebimento BC Infinity',
    '40 Expedição BC Infinity'
]

for exp in expurgos_iniciais:
    stmt = select(database.ExpurgoLocalDescarga).where(database.ExpurgoLocalDescarga.local_descarga == exp)
    if not db.scalar(stmt):
        db.add(database.ExpurgoLocalDescarga(local_descarga=exp, data_inicio_vigencia=date(2025, 1, 1), ativo=True))

db.commit()
db.close()
print("Parâmetros operacionais cadastrados com sucesso!")
