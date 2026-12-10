USE polizas_crm;

CREATE TABLE IF NOT EXISTS soportecs_numeros (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  telefono   VARCHAR(30) NOT NULL,
  etiqueta   VARCHAR(100),
  activo     TINYINT(1) NOT NULL DEFAULT 1,
  creado_en  DATETIME DEFAULT CURRENT_TIMESTAMP
);
