// Cibles des tests de charge et parcours d'un utilisateur virtuel (VU).
//
// Par défaut, la charge passe par Toxiproxy : les pannes injectées avec la
// commande toxi s'appliquent au test. DIRECT=1 vise l'application sans proxy.
import http from 'k6/http';
import { check, sleep } from 'k6';

const CIBLES = {
  // nom : proxy Toxiproxy, accès direct, chemins visités (tirés au hasard)
  site: {
    proxy: 'http://toxiproxy:18080',
    direct: 'http://pilat-web',
    chemins: ['/', '/', '/', '/styles.css'],
  },
  api: {
    proxy: 'http://toxiproxy:15000',
    direct: 'http://demo-flask:5000',
    chemins: ['/', '/', '/', '/health', '/slow'],
  },
  glpi: {
    proxy: 'http://toxiproxy:18090',
    direct: 'http://glpi',
    chemins: ['/'],
  },
  grafana: {
    proxy: 'http://toxiproxy:13000',
    direct: 'http://grafana:3000',
    chemins: ['/api/health', '/login'],
  },
};

const nom = __ENV.CIBLE || 'site';
const cible = CIBLES[nom];
if (!cible) {
  throw new Error(`Cible inconnue : ${nom} (possibles : ${Object.keys(CIBLES).join(', ')})`);
}
const base = __ENV.DIRECT === '1' ? cible.direct : cible.proxy;

// Seuils communs : 95 % des requêtes (hors /slow) en moins de 800 ms, moins de 1 % d'erreurs.
// Un seuil dépassé ne coupe pas le test, il est signalé à la fin (code retour 99).
export const SEUILS = {
  // /slow (demo-flask) répond en 0,5 à 2 s exprès : il est exclu du seuil de latence
  'http_req_duration{lent:non}': ['p(95)<800'],
  http_req_failed: ['rate<0.01'],
  checks: ['rate>0.99'],
};

export function infos() {
  return `cible ${nom} -> ${base}`;
}

// Une visite : une page au hasard, vérification du statut, une seconde de pause
export function visite() {
  const chemin = cible.chemins[Math.floor(Math.random() * cible.chemins.length)];
  const tags = { name: chemin, lent: chemin === '/slow' ? 'oui' : 'non' };
  const res = http.get(base + chemin, { tags, timeout: '30s' });
  check(res, { 'statut 2xx/3xx': (r) => r.status >= 200 && r.status < 400 });
  sleep(1);
}
