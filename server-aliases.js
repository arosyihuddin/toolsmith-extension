function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function addServerAliases(servers) {
  const used = new Set();
  return servers.map((server) => {
    const base = (server.label || hostOf(server.url)).toLowerCase().normalize("NFKD")
      .replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "server";
    let alias = base;
    for (let suffix = 2; used.has(alias); suffix++) alias = `${base}-${suffix}`;
    used.add(alias);
    return { ...server, alias };
  });
}
