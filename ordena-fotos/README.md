# Ordena fotos

Compara carpetes amb fotos i vídeos amb un àlbum general, troba què hi falta i què hi és repetit, i ho mou a la carpeta de l’any i el mes que toca. És una sola pàgina web que funciona sense connexió. No puja res, no esborra res i no sobreescriu cap fitxer.

## Com es fa servir

1. Obre `index.html` amb Chrome o Edge en un ordinador.
2. Tria l’àlbum general (destí) i una o més carpetes d’origen, i prem **Compara amb l’àlbum**. Si l’àlbum triat és la carpeta d’un any (com “2013”) o d’un mes, només es busquen fotos d’aquelles dates.
3. Repassa les pestanyes:
   - **No són a l’àlbum**: aniran a la seva carpeta de mes. Si no existeix, es crea amb el mateix estil de noms que ja té l’àlbum.
   - **Cal revisar el mes**: sense data fiable, o imatges molt petites. El mes el tries tu.
   - **Idèntiques**: còpies exactes.
   - **Mateixa foto, altra versió**: proposa quedar-se la de més resolució i, si és igual, la que pesa més.
   - **Semblants**: fotos diferents fetes amb menys de dos minuts de diferència d’una de l’àlbum.
4. A **Revisa i mou**, comprova el resum i prem **Mou-ho ara**. Ho pots desfer mentre no tanquis la pàgina.

### Ordenar l’origen i passar mesos sencers

- **Ordena les carpetes d’origen** posa les fotos en carpetes d’any i mes dins de la mateixa carpeta d’origen. Treu les carpetes que queden buides.
- **Passa mesos sencers a l’àlbum** mou les carpetes de mes que l’àlbum no té, amb tot el que hi ha a dins. Les que ja hi són es comparen foto a foto.

### A poc a poc

- A **Part** tries què revises: un any, un mes o una carpeta d’origen. Les pestanyes i **Mou-ho ara** només afecten aquella part.
- **Dona-les per revisades** amaga les que has decidit deixar on són.
- Les decisions i l’anàlisi queden desades al navegador. Un altre dia, obre la mateixa adreça amb el mateix navegador i prem **Continua on ho vas deixar**.
- Quan ja s’ha mirat l’àlbum, pots començar amb **Revisa el que ja s’ha mirat** i continuar l’anàlisi més endavant.

Si esborres les dades del navegador es perden les decisions pendents, però no cap foto ni cap moviment fet.

Les repetides van a una carpeta “To delete” amb la data, dins de cada carpeta triada. Mira-la abans de llençar-la.

La data surt de la foto, del `.json` de Google Takeout, del nom del fitxer o de la carpeta on és, per aquest ordre. No es toquen les biblioteques d’aplicacions, com la de Fotos d’Apple. De les fotos RAW i TIFF només es troben les còpies idèntiques.

S’ha provat amb Chrome a Linux i amb fotos inventades. Comença amb una carpeta petita.

## Com es canvia

Edita els fitxers de `source/` i torna a generar la pàgina des d’aquesta carpeta:

    python3 source/build.py ../takeout-duplicate-finder/source/vendor/libheif-bundle.js index.html

- `compare.js`, `worker.js`: comparació de fotos, compartida amb el Takeout duplicate finder
- `album.js`: carpetes d’any i mes, dates, propostes i moviments
- `ui.js`, `index.src.html`: la pàgina

Les fotos HEIC es descodifiquen amb [libheif-js](https://github.com/catdad-experiments/libheif-js) 1.23.7, sense modificar, amb llicència LGPL-3.0 (`../takeout-duplicate-finder/source/vendor/LICENSE-libheif`).
