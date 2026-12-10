const express = require("express");
const { body } = require("express-validator");
const db = require("../../database/connection");
const validate = require("../../middlewares/validate");
const { ok, created, notFound } = require("../../utils/response");

const router = express.Router();

const verifyBearerToken = require("../../middlewares/verifyBearerToken");

router.get("/", verifyBearerToken, async (req, res, next) => {
  try {
    const [rows] = await db.query(
      "SELECT * FROM soportecs_numeros ORDER BY creado_en DESC",
    );
    ok(res, rows);
  } catch (e) {
    next(e);
  }
});

const validarNumero = [
  body("telefono").trim().notEmpty().withMessage("El teléfono es requerido."),
  body("etiqueta").optional({ checkFalsy: true }).isString(),
];

router.post(
  "/",
  verifyBearerToken,
  validarNumero,
  validate,
  async (req, res, next) => {
    try {
      const { telefono, etiqueta } = req.body;
      const [result] = await db.query(
        "INSERT INTO soportecs_numeros (telefono, etiqueta) VALUES (?, ?)",
        [telefono, etiqueta || null],
      );
      const [rows] = await db.query(
        "SELECT * FROM soportecs_numeros WHERE id = ?",
        [result.insertId],
      );
      created(res, rows[0]);
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  "/:id",
  verifyBearerToken,
  async (req, res, next) => {
    try {
      const [check] = await db.query(
        "SELECT id FROM soportecs_numeros WHERE id = ?",
        [req.params.id],
      );
      if (!check.length) return notFound(res);

      const { telefono, etiqueta, activo } = req.body;
      await db.query(
        `UPDATE soportecs_numeros
         SET telefono = COALESCE(?, telefono),
             etiqueta = COALESCE(?, etiqueta),
             activo = COALESCE(?, activo)
         WHERE id = ?`,
        [telefono || null, etiqueta || null, activo ?? null, req.params.id],
      );

      const [rows] = await db.query(
        "SELECT * FROM soportecs_numeros WHERE id = ?",
        [req.params.id],
      );
      ok(res, rows[0]);
    } catch (e) {
      next(e);
    }
  },
);

router.delete("/:id", verifyBearerToken, async (req, res, next) => {
  try {
    const [check] = await db.query(
      "SELECT id FROM soportecs_numeros WHERE id = ?",
      [req.params.id],
    );
    if (!check.length) return notFound(res);
    await db.query("DELETE FROM soportecs_numeros WHERE id = ?", [
      req.params.id,
    ]);
    ok(res, { id: Number(req.params.id) });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
