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


def run_js(name):
    here = os.path.dirname(__file__)
    p = subprocess.run(['node', '--test', os.path.join(here, name)],
                       capture_output=True, text=True, encoding='utf-8', errors='replace')
    sys.stdout.reconfigure(errors='replace'); sys.stderr.reconfigure(errors='replace')
    print(p.stdout); print(p.stderr, file=sys.stderr)
    assert p.returncode == 0


def test_regress_js():
    run_js('regress.test.mjs')


def test_variety_js():
    """堰堤の種類・水通し (袖)・同じ計画の複数の堰堤"""
    run_js('variety.test.mjs')


def test_sources_js():
    """土砂の出どころ (場所ごと・谷ごとの量が流出土砂量の式と合う)"""
    run_js('sources.test.mjs')


def test_protect_js():
    """家を守れる場所の探索"""
    run_js('protect.test.mjs')


def test_wing_js():
    """袖まで積もったときの量 (参考)"""
    run_js('wing.test.mjs')
