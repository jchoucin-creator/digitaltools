"""Builds the single-file page.
Usage: python3 source/build.py ../takeout-duplicate-finder/source/vendor/libheif-bundle.js index.html"""
import sys, pathlib
here = pathlib.Path(__file__).parent
read = lambda n: (here / n).read_text(encoding='utf-8')
heif = pathlib.Path(sys.argv[1]).read_text(encoding='utf-8')
assert '</script' not in heif.lower() and '<!--' not in heif
page = read('index.src.html')
for key, val in {'/*HEIF*/': heif, '/*WORKER*/': read('compare.js') + read('worker.js'), '/*MAIN*/': read('compare.js') + read('album.js') + read('ui.js')}.items():
    assert page.count(key) == 1
    a, b = page.split(key); page = a + val + b
pathlib.Path(sys.argv[2]).write_text(page, encoding='utf-8')
