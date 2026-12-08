import { DomainError } from './errors.js';

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 1024;

// Regla de contraseñas NUEVAS (registro, alta administrativa, cambio y restablecimiento). El login no la usa:
// las cuentas existentes siguen entrando con la contraseña que ya tienen.
export function assertValidNewPassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    throw new DomainError(`La contraseña debe tener al menos ${PASSWORD_MIN_LENGTH} caracteres.`, 'PASSWORD_TOO_SHORT', { minLength: PASSWORD_MIN_LENGTH });
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw new DomainError('La contraseña excede el máximo permitido.', 'PASSWORD_TOO_LONG', { maxLength: PASSWORD_MAX_LENGTH });
  }
}
