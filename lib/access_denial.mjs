// Filesystem access is denied when the kernel rejects the caller or when the
// containing mount is read-only. macOS reports EROFS for access(W_OK) on `/`
// in configurations where Linux commonly reports EACCES.
const DENIED_ACCESS_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

export function requireAccessDenied(operation, message) {
  try { operation(); }
  catch (error) {
    if (DENIED_ACCESS_CODES.has(error?.code)) return;
    throw new Error(message);
  }
  throw new Error(message);
}
