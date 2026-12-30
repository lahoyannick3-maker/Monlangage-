// Suit l'application de la règle des messages d'erreur.
// Usage : node scripts/controle-erreurs.js [--liste]
const lignes = require('fs').readFileSync(__dirname + '/../www/index.html', 'utf8').split('\n');
const devine = [], explicite = [];
let faites = 0, relues = 0;
lignes.forEach((l, i) => {
  if (/^\s*\/\//.test(l)) return; // commentaire
  faites += (l.match(/throw errMLG\(/g) || []).length;
  relues += (l.match(/throw errRelu\(/g) || []).length;
  for (const m of l.matchAll(/throw new (Error|Erreur(?!Langage)\w*)\(/g)) (m[1] === 'Error' ? devine : explicite).push((i + 1) + ': ' + l.slice(m.index, m.index + 100));
});
console.log('Écrites en trois champs : ' + faites);
console.log('Code relu (texte à revoir) : ' + relues);
console.log('Restantes, code deviné : ' + devine.length);
console.log('Restantes, code sûr (texte à revoir) : ' + explicite.length);
if (process.argv.includes('--liste')) console.log(devine.concat(explicite).join('\n'));
