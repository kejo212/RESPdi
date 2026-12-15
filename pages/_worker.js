// Cloudflare Pages — roteador do RESPdi.
//
// O projeto Pages é upload direto (sem Git). Este arquivo faz duas coisas:
//   1. encaminha /api/* para o Worker real (respdi.respdi-cloudflare.workers.dev),
//      onde vive a API (D1 + Firebase);
//   2. deixa todo o resto (HTML, CSS, JS, imagens) ser servido pelos arquivos
//      estáticos do próprio Pages, conforme _routes.json.
//
// Mantido no repositório de propósito: sem ele, um upload novo do Pages
// derrubaria todas as chamadas de API do site.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return new Response("Não encontrado", { status: 404 });
    }
    const destino =
      "https://respdi.respdi-cloudflare.workers.dev" +
      url.pathname +
      url.search;
    // Reaproveita o Request: método, cabeçalhos e corpo seguem intactos.
    return fetch(destino, request);
  },
};
