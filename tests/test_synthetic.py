import os, subprocess, sys
from make_synthetic import main as make


def test_core_js(tmp_path):
    make(str(tmp_path))
    env = dict(os.environ, SYNTH_DIR=str(tmp_path))
    here = os.path.dirname(__file__)
    p = subprocess.run(['node', '--test', os.path.join(here, 'core.test.mjs')], env=env,
                       capture_output=True, text=True, encoding='utf-8', errors='replace')
    sys.stdout.reconfigure(errors='replace'); sys.stderr.reconfigure(errors='replace')
    print(p.stdout); print(p.stderr, file=sys.stderr)
    assert p.returncode == 0


def test_regress_js():
    here = os.path.dirname(__file__)
    p = subprocess.run(['node', '--test', os.path.join(here, 'regress.test.mjs')],
                       capture_output=True, text=True, encoding='utf-8', errors='replace')
    sys.stdout.reconfigure(errors='replace'); sys.stderr.reconfigure(errors='replace')
    print(p.stdout); print(p.stderr, file=sys.stderr)
    assert p.returncode == 0
