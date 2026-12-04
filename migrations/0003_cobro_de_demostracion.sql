-- Cobro de demostración: el banco cobra un monto chico (un centavo) y Qadra registra el pago por el monto del cobro.
-- Solo se agregan columnas; los renglones que ya existen quedan como cobros normales (NULL o 0).

-- Lo que pey cobra de verdad por este cobro. NULL = el monto del cobro (cobro normal).
ALTER TABLE cobros ADD COLUMN cobro_real_centavos INTEGER CHECK (cobro_real_centavos IS NULL OR cobro_real_centavos > 0);

-- 1 = cada pago por exactamente monto_centavos (lo que cobra pey) se registra como lo que falta de la cuota actual.
ALTER TABLE qr_fijos ADD COLUMN representa INTEGER NOT NULL DEFAULT 0;

-- Lo que llegó de verdad del banco. monto_centavos es lo registrado (lo que se aplica a las cuotas).
-- NULL en renglones anteriores: ahí lo cobrado es monto_centavos.
ALTER TABLE pagos ADD COLUMN cobrado_centavos INTEGER CHECK (cobrado_centavos IS NULL OR cobrado_centavos > 0);
