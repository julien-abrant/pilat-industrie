// Pic : 10 utilisateurs, puis 300 d'un coup pendant 1 min, puis retour à 10 (3 min).
// Vérifie que la cible encaisse une rafale et revient à la normale ensuite.
import { SEUILS, visite, infos } from '../lib/cibles.js';

export const options = {
  stages: [
    { duration: '30s', target: 10 },
    { duration: '10s', target: 300 },
    { duration: '1m', target: 300 },
    { duration: '10s', target: 10 },
    { duration: '1m', target: 10 },
    { duration: '10s', target: 0 },
  ],
  thresholds: SEUILS,
};

export function setup() { console.log(`pic, ${infos()}`); }
export default visite;
