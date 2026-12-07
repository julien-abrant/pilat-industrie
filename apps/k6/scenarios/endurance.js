// Endurance : 30 utilisateurs pendant 30 min (34 min au total).
// Révèle ce qui se dégrade avec le temps : fuite mémoire, disque, connexions.
import { SEUILS, visite, infos } from '../lib/cibles.js';

export const options = {
  stages: [
    { duration: '2m', target: 30 },
    { duration: '30m', target: 30 },
    { duration: '2m', target: 0 },
  ],
  thresholds: SEUILS,
};

export function setup() { console.log(`endurance, ${infos()}`); }
export default visite;
