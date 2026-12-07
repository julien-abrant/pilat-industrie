// Charge : montée à 20 utilisateurs, palier de 3 min, descente (5 min au total).
// Mesure le comportement sous une charge normale attendue.
import { SEUILS, visite, infos } from '../lib/cibles.js';

export const options = {
  stages: [
    { duration: '1m', target: 20 },
    { duration: '3m', target: 20 },
    { duration: '1m', target: 0 },
  ],
  thresholds: SEUILS,
};

export function setup() { console.log(`charge, ${infos()}`); }
export default visite;
