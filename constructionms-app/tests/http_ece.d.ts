declare module 'http_ece' {
  const ece: { decrypt(buffer: Buffer, params: { version: string; privateKey: import('node:crypto').ECDH; authSecret: Buffer }): Buffer }
  export default ece
}
