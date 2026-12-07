// Panne : casse volontairement demo-flask pour vérifier son SLO de disponibilité (docs/slo.md).
//
// Active le mode panne de demo-flask (POST /chaos) : pendant DUREE minutes, une part
// TAUX de toutes les requêtes reçues (trafic interne, sondes) échoue en 503. Le volume
// de trafic ne change pas : c'est une vraie panne, pas une surcharge. Le scénario
// affiche ensuite l'état de /health toutes les 15 s, et arrête la panne à la fin
// (ou sur Ctrl+C).
//
//   charge panne api                         panne totale de 5 min
//   charge panne api -e DUREE=3 -e TAUX=0.1  10 % d'échecs pendant 3 min
//
// Repères (SLO 99,9 %) : les sondes échouent dans la proportion TAUX, d'où un burn rate
// d'environ TAUX x 1000 pour l'infrastructure et la catégorie Applications. Avec TAUX=1, l'alerte SondeHTTPEnEchec part en 2 min.
import http from 'k6/http';
import { check, sleep } from 'k6';

const API = 'http://demo-flask:5000'; // pilotage direct, sans Toxiproxy
const DUREE = parseFloat(__ENV.DUREE || '5');
const TAUX = parseFloat(__ENV.TAUX || '1');

export const options = {
  vus: 1,
  duration: `${DUREE * 60}s`,
  thresholds: {}, // les échecs sont le but : aucun seuil
};

export function setup() {
  if ((__ENV.CIBLE || 'site') !== 'api') {
    throw new Error('Le scénario panne ne vise que demo-flask : charge panne api');
  }
  const res = http.post(`${API}/chaos?minutes=${DUREE}&taux=${TAUX}`);
  check(res, { 'mode panne activé': (r) => r.status === 200 });
  console.log(`panne : ${TAUX * 100} % d'échecs sur demo-flask pendant ${DUREE} min`);
}

export default function () {
  const res = http.get(`${API}/health`, { tags: { name: '/health' } });
  console.log(`/health -> ${res.status}`);
  sleep(15);
}

export function teardown() {
  http.post(`${API}/chaos?minutes=0`);
  console.log('panne arrêtée : demo-flask répond de nouveau normalement');
}
