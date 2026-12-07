// Stress : paliers de 50, 100 puis 200 utilisateurs (17 min au total).
// Cherche le point de rupture : à quel palier la latence ou les erreurs décrochent.
import { SEUILS, visite, infos } from '../lib/cibles.js';

export const options = {
  stages: [
    { duration: '2m', target: 50 },
    { duration: '3m', target: 50 },
    { duration: '2m', target: 100 },
    { duration: '3m', target: 100 },
    { duration: '2m', target: 200 },
    { duration: '3m', target: 200 },
    { duration: '2m', target: 0 },
  ],
  thresholds: SEUILS,
};

export function setup() { console.log(`stress, ${infos()}`); }
export default visite;
