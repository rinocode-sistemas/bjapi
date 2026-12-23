class HttpError extends Error {
  // `codigo` (opcional): identificador estável do motivo, para o cliente
  // decidir sem depender do texto da mensagem (ex.: rotas /api/pdv).
  constructor(status, message, codigo) {
    super(message);
    this.status = status;
    if (codigo) this.codigo = codigo;
  }
}

module.exports = { HttpError };
