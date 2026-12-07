// Fumée : 1 utilisateur pendant 30 s. Vérifie que la cible répond avant un vrai test.
import { SEUILS, visite, infos } from '../lib/cibles.js';

export const options = {
  vus: 1,
  duration: '30s',
  thresholds: SEUILS,
};

export function setup() { console.log(`fumée, ${infos()}`); }
export default visite;
