// Proxy do Cloudflare Pages para o Worker atual do RESPdi.
//
// O frontend continua chamando /api/* no mesmo domínio. Requisições de API são
// encaminhadas para o Worker que já existe em workers.dev (D1 + Firebase).
// Os arquivos estáticos são servidos pelo próprio Pages via env.ASSETS.
//
// O Worker original NÃO é alterado nem removido. Esta camada serve para
// contornar redes que bloqueiam o sufixo workers.dev.

const API_ORIGIN = "https://respdi.respdi-cloudflare.workers.dev";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // O Pages redireciona .html para a URL sem extensão (308). O Google exige
    // que o arquivo de verificação responda 200 no caminho exato com .html.
    if (url.pathname.startsWith("/google") && url.pathname.endsWith(".html")) {
      const direto = await env.ASSETS.fetch(request);
      if (direto.status < 300 || direto.status >= 400) return direto;
      const semExtensao = new URL(url.pathname.replace(/\.html$/, ""), url);
      return env.ASSETS.fetch(new Request(semExtensao, request));
    }

    if (url.pathname.startsWith("/api/")) {
      const destino = new URL(url.pathname + url.search, API_ORIGIN);
      return fetch(new Request(destino, request));
    }

    return env.ASSETS.fetch(request);
  },
};
