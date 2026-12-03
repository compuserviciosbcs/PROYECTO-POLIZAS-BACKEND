USE polizas_crm;

ALTER TABLE mantenimientos
  ADD UNIQUE KEY uq_mantenimiento_incidencia (incidencia_id);
