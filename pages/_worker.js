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

    // Rota para questão compartilhada: /q/:qid -> serve questao.html
    // O Pages platform reescreve /q/* para /questao (sem extensão) via _redirects.
    // O asset serving mapeia /questao para /questao.html automaticamente.
    if (url.pathname.startsWith("/q/") || url.pathname === "/questao") {
      const targetPath = url.pathname.startsWith("/q/") ? "/questao" : url.pathname;
      const questaoHtml = new URL(targetPath, url);
      try {
        const asset = await env.ASSETS.fetch(new Request(questaoHtml, { ...request, redirect: "manual" }));
        if (asset.status !== 404) {
          if ([301, 302, 303, 307, 308].includes(asset.status)) {
            const location = asset.headers.get("location");
            if (location) {
              const redirectUrl = new URL(location, url);
              const finalAsset = await env.ASSETS.fetch(new Request(redirectUrl, { ...request, redirect: "manual" }));
              if (finalAsset.status !== 404) return finalAsset;
            }
          } else {
            return asset;
          }
        }
      } catch (err) {
        console.error("Erro ao carregar questao.html", err);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
