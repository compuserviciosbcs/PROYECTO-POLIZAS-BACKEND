const express = require("express");
const { body } = require("express-validator");
const db = require("../../database/connection");
const validate = require("../../middlewares/validate");
const { ok, created, badRequest } = require("../../utils/response");
const { crearIncidencia } = require("../incidencias/incidencias.routes");
const { crearEventoCalendario } = require("../calendario/calendario.routes");

const verifyBotApiKey = require("../../middlewares/verifyBotApiKey");

const router = express.Router();

/**
 * Contrato esperado del bot para creación de incidencias:
 *
 * REMOTA
 * {
 *   "cliente": {
 *     "empresa": "Grupo Constructor Novatek S.A. de C.V.",   // o usa "rfc" (más confiable)
 *     "rfc": "GCN920315AB2",
 *     "usuario": "Roberto Salinas",
 *     "telefono": "664-111-2233"
 *   },
 *   "poliza": {
 *     "nombre": "Póliza Empresarial"                          // póliza activa detectada por el bot
 *   },
 *   "incidencia": {
 *     "asunto": "Error en módulo de nóminas",
 *     "descripcion": "El sistema arroja error al cerrar nómina...",
 *     "clasificacion": "remota",                              // "remota" | "presencial"
 *     "prioridad": "alta",                                    // opcional, default "media"
 *     "anydesk_id": "123 456 789"                             // OBLIGATORIO/RECOMENDADO si clasificacion = remota
 *   }
 * }
 *
 * Efecto cuando clasificacion = "presencial":
 *   1. Se crea la incidencia + su registro en citas_presenciales (detalle del ticket).
 *   2. Se crea AUTOMÁTICAMENTE un evento en `mantenimientos` con tipo='incidencia',
 *      visible en el módulo de Calendario, con duración de 1 hora por default.
 *
 * PRESENCIAL
 *
 * {
 *   "cliente": {
 *     "empresa": "Grupo Constructor Novatek S.A. de C.V.",
 *     "rfc": "GCN920315AB2",
 *     "usuario": "Roberto Salinas",
 *     "telefono": "664-111-2233"
 *   },
 *   "poliza": {
 *     "nombre": "Póliza Empresarial"
 *   },
 *   "incidencia": {
 *     "asunto": "Falla en servidor local de impresión",
 *     "descripcion": "No enciende el switch del rack principal...",
 *     "clasificacion": "presencial",
 *     "prioridad": "alta",
 *     "cita": {                                               // OBLIGATORIO si clasificacion = presencial
 *       "fecha": "2026-06-25",                                // YYYY-MM-DD — requerido
 *       "hora": "10:00",                                      // HH:mm      — requerido
 *       "direccion": "Av. Insurgentes #450, Piso 3",
 *       "contacto": "Roberto Salinas",
 *       "telefono": "664-111-2233"
 *     }
 *   }
 * }
 *
 */

// ── Helper: resuelve empresa por RFC o nombre ────────────────────
async function resolverEmpresa({ rfc, empresa }) {
  if (rfc) {
    const [rows] = await db.query(
      "SELECT * FROM empresas WHERE rfc = ? LIMIT 1",
      [rfc],
    );
    if (rows.length) return rows[0];
  }
  if (empresa) {
    const [rows] = await db.query(
      "SELECT * FROM empresas WHERE nombre = ? OR nombre LIKE ? LIMIT 1",
      [empresa, `%${empresa}%`],
    );
    if (rows.length) return rows[0];
  }
  return null;
}

const normalizarTelefono = (telefono) =>
  telefono ? String(telefono).replace(/\D/g, "").slice(-10) : null;

const TELEFONO_SQL_NORMALIZADO =
  "RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(telefono, '-', ''), ' ', ''), '+', ''), '(', ''), ')', ''), 10)";

// ── Helper: resuelve usuario por nombre o teléfono dentro de la empresa ─
async function resolverUsuario(empresaId, { usuario, telefono }) {
  if (!usuario && !telefono) return null;

  const telefonoNormalizado = normalizarTelefono(telefono);

  let sql = "SELECT * FROM usuarios WHERE empresa_id = ? AND (";
  const params = [empresaId];
  const conds = [];

  if (usuario) {
    conds.push("nombre = ? OR nombre LIKE ?");
    params.push(usuario, `%${usuario}%`);
  }
  if (telefonoNormalizado) {
    conds.push(`${TELEFONO_SQL_NORMALIZADO} = ?`);
    params.push(telefonoNormalizado);
  }

  sql += conds.join(" OR ") + ") LIMIT 1";
  const [rows] = await db.query(sql, params);
  return rows[0] || null;
}

async function esNumeroSoporteCS(telefono) {
  const telefonoNormalizado = normalizarTelefono(telefono);
  if (!telefonoNormalizado) return false;

  const [rows] = await db.query(
    `SELECT id FROM soportecs_numeros
     WHERE activo = 1 AND ${TELEFONO_SQL_NORMALIZADO} = ?
     LIMIT 1`,
    [telefonoNormalizado],
  );
  return rows.length > 0;
}

async function resolverContactoSoporteCS(empresaId) {
  const [existente] = await db.query(
    "SELECT * FROM usuarios WHERE empresa_id = ? AND nombre = 'SoporteCS' LIMIT 1",
    [empresaId],
  );
  if (existente.length) return existente[0];

  const [result] = await db.query(
    "INSERT INTO usuarios (empresa_id, nombre, cargo) VALUES (?, 'SoporteCS', 'Reportado por soporte interno')",
    [empresaId],
  );
  const [rows] = await db.query("SELECT * FROM usuarios WHERE id = ?", [
    result.insertId,
  ]);
  return rows[0];
}

// ── Helper: resuelve la póliza ACTIVA vinculada a la empresa ────
async function resolverPolizaActiva(empresaId, { poliza_nombre } = {}) {
  let sql = `
    SELECT ep.id AS empresa_poliza_id, ep.*, p.nombre AS poliza_nombre
    FROM empresa_polizas ep
    JOIN polizas p ON p.id = ep.poliza_id
    WHERE ep.empresa_id = ? AND ep.activa = 1`;
  const params = [empresaId];

  if (poliza_nombre) {
    sql += " AND p.nombre LIKE ?";
    params.push(`%${poliza_nombre}%`);
  }

  sql += " ORDER BY ep.creado_en DESC LIMIT 1";
  const [rows] = await db.query(sql, params);

  if (rows.length) return rows[0];

  if (poliza_nombre) {
    const [fallback] = await db.query(
      `SELECT ep.id AS empresa_poliza_id, ep.*, p.nombre AS poliza_nombre
       FROM empresa_polizas ep
       JOIN polizas p ON p.id = ep.poliza_id
       WHERE ep.empresa_id = ? AND ep.activa = 1
       ORDER BY ep.creado_en DESC LIMIT 1`,
      [empresaId],
    );
    return fallback[0] || null;
  }

  return null;
}

// ── GET /api/webhooks/bot/poliza ─────────────────────────────────
router.get("/bot/poliza", async (req, res, next) => {
  try {
    const { rfc, empresa: nombreEmpresa } = req.query;

    if (!rfc && !nombreEmpresa) {
      return badRequest(
        res,
        "Debes proporcionar el 'rfc' o el nombre de la 'empresa' para consultar.",
      );
    }

    // 1. Resolver la empresa
    const empresa = await resolverEmpresa({ rfc, empresa: nombreEmpresa });
    if (!empresa) {
      return res.status(444).json({
        ok: false,
        message: `No localicé ninguna empresa que coincida con esos datos.`,
      });
    }

    if (empresa.estatus === "inactivo") {
      return res.status(200).json({
        ok: true,
        activo: false,
        empresa: empresa.nombre,
        message: `La empresa ${empresa.nombre} se encuentra inactiva en el sistema.`,
      });
    }

    // 2. Resolver la póliza activa
    const polizaActiva = await resolverPolizaActiva(empresa.id);
    if (!polizaActiva) {
      return res.status(200).json({
        ok: true,
        activo: false,
        empresa: empresa.nombre,
        message: `La empresa ${empresa.nombre} no cuenta con ninguna póliza activa actualmente.`,
      });
    }

    // 3. Consultar los servicios vinculados a esa póliza específica
    const [servicios] = await db.query(
      `SELECT s.nombre, s.descripcion 
         FROM servicios s
         JOIN poliza_servicios ps ON ps.servicio_id = s.id
         WHERE ps.poliza_id = ?`,
      [polizaActiva.poliza_id],
    );

    // 4. Responder con los datos estructurados y un mensaje pre-armado para el bot
    return ok(res, {
      empresa: empresa.nombre,
      poliza_activa: {
        nombre: polizaActiva.poliza_nombre,
        fecha_inicio: polizaActiva.fecha_inicio,
        fecha_fin: polizaActiva.fecha_fin,
        servicios_incluidos: servicios,
      },
      mensaje_sugerido: `Confirmado. Tu empresa "${empresa.nombre}" cuenta con la póliza activa "${polizaActiva.poliza_nombre}". Te cubre los siguientes servicios: ${servicios.map((s) => s.nombre).join(", ")}.`,
    });
  } catch (e) {
    next(e);
  }
});

// ── POST /api/webhooks/bot/incidencia ────────────────────────────
const validarPayload = [
  body("incidencia.asunto")
    .trim()
    .notEmpty()
    .withMessage("El asunto es requerido."),
  body("incidencia.descripcion")
    .trim()
    .notEmpty()
    .withMessage("La descripción es requerida."),
  body("incidencia.clasificacion")
    .isIn(["remota", "presencial"])
    .withMessage("Clasificación inválida."),
  body("incidencia.anydesk_id").optional({ checkFalsy: true }).isString(),
  body("incidencia.cita.fecha")
    .if(body("incidencia.clasificacion").equals("presencial"))
    .notEmpty()
    .withMessage(
      "La fecha de la cita es requerida para incidencias presenciales.",
    ),
  body("incidencia.cita.hora")
    .if(body("incidencia.clasificacion").equals("presencial"))
    .notEmpty()
    .withMessage(
      "La hora de la cita es requerida para incidencias presenciales.",
    ),
];

router.post(
  "/bot/incidencia",
  validarPayload,
  validate,
  async (req, res, next) => {
    try {
      const { cliente = {}, poliza = {}, incidencia = {} } = req.body;

      // 1. Resolver empresa — sin esto no podemos continuar
      const empresa = await resolverEmpresa({
        rfc: cliente.rfc,
        empresa: cliente.empresa,
      });
      if (!empresa) {
        return badRequest(
          res,
          `No se encontró ninguna empresa que coincida con "${cliente.empresa || cliente.rfc}". ` +
            `Verifica el directorio de empresas o registra el cliente manualmente.`,
        );
      }

      if (empresa.estatus === "inactivo") {
        return badRequest(
          res,
          `La empresa "${empresa.nombre}" está marcada como inactiva. No se puede crear la incidencia automáticamente.`,
        );
      }

      // 2. Resolver usuario afectado dentro de esa empresa.
      let usuario;
      if (await esNumeroSoporteCS(cliente.telefono)) {
        usuario = await resolverContactoSoporteCS(empresa.id);
      } else {
        usuario = await resolverUsuario(empresa.id, {
          usuario: cliente.usuario,
          telefono: cliente.telefono,
        });
        if (!usuario) {
          return badRequest(
            res,
            `El número ${cliente.telefono || "proporcionado"} no está registrado como contacto de "${empresa.nombre}". ` +
              `Registra el contacto en el directorio de empresas, o si es un número de SoporteCS agrégalo en Ajustes.`,
          );
        }
      }

      // 3. Resolver póliza activa vinculada a la empresa
      const polizaVinculada = await resolverPolizaActiva(empresa.id, {
        poliza_nombre: poliza.nombre,
      });

      if (!polizaVinculada) {
        return badRequest(
          res,
          `La empresa "${empresa.nombre}" no tiene ninguna póliza activa vinculada. ` +
            `No se puede generar la incidencia sin cobertura vigente.`,
        );
      }

      // 4. Crear la incidencia reutilizando la lógica del módulo de incidencias
      const incidenciaCreada = await crearIncidencia({
        empresa_id: empresa.id,
        usuario_id: usuario.id,
        empresa_poliza_id: polizaVinculada.empresa_poliza_id,
        tecnico_id: null,
        asunto: incidencia.asunto,
        descripcion: incidencia.descripcion,
        clasificacion: incidencia.clasificacion,
        prioridad: incidencia.prioridad || "media",
        anydesk_id: incidencia.anydesk_id || null,
        cita:
          incidencia.clasificacion === "presencial" ? incidencia.cita : null,
      });

      // 5. Si es presencial, agendar automáticamente en el calendario
      let eventoCalendario = null;
      if (
        incidencia.clasificacion === "presencial" &&
        incidencia.cita?.fecha &&
        incidencia.cita?.hora
      ) {
        const inicio = `${incidencia.cita.fecha} ${incidencia.cita.hora}:00`;

        const [horaStr, minStr] = incidencia.cita.hora.split(":");
        const horaFin = (parseInt(horaStr, 10) + 1).toString().padStart(2, "0");
        const fin = `${incidencia.cita.fecha} ${horaFin}:${minStr}:00`;

        eventoCalendario = await crearEventoCalendario({
          empresa_id: empresa.id,
          tecnico_id: null,
          incidencia_id: incidenciaCreada.id,
          tipo: "incidencia",
          titulo: `${incidenciaCreada.ticket} — ${incidencia.asunto}`,
          descripcion: incidencia.cita.direccion
            ? `Contacto: ${incidencia.cita.contacto || "—"} · Tel: ${incidencia.cita.telefono || "—"} · ${incidencia.cita.direccion}`
            : incidencia.descripcion,
          fecha_inicio: inicio,
          fecha_fin: fin,
        });
      }

      // 6. Responder al bot con el ticket generado para que notifique al cliente
      created(res, {
        ticket: incidenciaCreada.ticket,
        empresa: empresa.nombre,
        usuario_detectado: usuario?.nombre || null,
        poliza_vinculada: polizaVinculada.poliza_nombre,
        estatus: incidenciaCreada.estatus,
        fecha_creacion: incidenciaCreada.fecha_creacion,
        incidencia_id: incidenciaCreada.id,
        anydesk_id: incidenciaCreada.anydesk_id || null,
        cita_agendada: eventoCalendario
          ? {
              fecha: incidencia.cita.fecha,
              hora: incidencia.cita.hora,
              evento_calendario_id: eventoCalendario.id,
            }
          : null,
        mensaje_sugerido: eventoCalendario
          ? `Hemos registrado tu reporte con el folio ${incidenciaCreada.ticket} y agendado la visita para el ${incidencia.cita.fecha} a las ${incidencia.cita.hora}. Cobertura vigente: ${polizaVinculada.poliza_nombre}.`
          : `Hemos registrado tu reporte con el folio ${incidenciaCreada.ticket}. Nuestro equipo lo atenderá conforme al SLA de tu póliza ${polizaVinculada.poliza_nombre}.`,
      });
    } catch (e) {
      next(e);
    }
  },
);

// ── GET /api/webhooks/bot/incidencia/:ticket ─────────────────────
router.get("/bot/incidencia/:ticket", async (req, res, next) => {
  try {
    const { ticket } = req.params;

    const [rows] = await db.query(
      `SELECT i.ticket, i.estatus, i.asunto, i.solucion_aplicada, i.fecha_cierre,
              e.nombre AS empresa_nombre
       FROM incidencias i
       JOIN empresas e ON e.id = i.empresa_id
       WHERE i.ticket = ? LIMIT 1`,
      [ticket],
    );

    if (!rows.length) {
      return res.status(404).json({
        ok: false,
        message: `No encontré ningún reporte con el folio ${ticket}.`,
      });
    }

    const inc = rows[0];

    return ok(res, {
      ticket: inc.ticket,
      empresa: inc.empresa_nombre,
      estatus: inc.estatus,
      asunto: inc.asunto,
      solucion_aplicada: inc.solucion_aplicada || null,
      fecha_cierre: inc.fecha_cierre || null,
      mensaje_sugerido: inc.solucion_aplicada
        ? `El folio ${inc.ticket} ("${inc.asunto}") ya fue cerrado. La solución técnica aplicada fue: ${inc.solucion_aplicada}.`
        : `El folio ${inc.ticket} ("${inc.asunto}") se encuentra actualmente con estatus: ${inc.estatus} y sigue en proceso de atención.`,
    });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
