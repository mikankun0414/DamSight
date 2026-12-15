"""画面の動作確認 (Playwright)。サーバー http://127.0.0.1:8088 が動いている前提。"""
import sys, time
sys.stdout.reconfigure(encoding='utf-8')
from playwright.sync_api import sync_playwright

out = sys.argv[1] if len(sys.argv) > 1 else 'work'
with sync_playwright() as p:
    b = p.chromium.launch(args=['--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
    pg = b.new_page(viewport={'width': 1500, 'height': 900})
    logs = []
    pg.on('console', lambda m: logs.append(f'{m.type}: {m.text}'))
    pg.on('pageerror', lambda e: logs.append(f'PAGEERROR: {e}'))
    pg.goto('http://127.0.0.1:8088/')
    pg.wait_for_function('document.getElementById("loading").hidden', timeout=120000)
    time.sleep(2)
    pg.screenshot(path=f'{out}/ui_1_load.png')
    # 集水面積の大きい渓流セルを1つ選んで堰堤を置く
    info = pg.evaluate('''() => {
      const {S, placeDam} = window.DamSight; const c = S.ctx;
      // 集水 0.3〜1 km2 の渓流で、中央付近のセル
      let best=-1, bd=1e9;
      for (let i=0;i<c.n;i++){ const a=c.acc[i]*c.cell*c.cell; if(a>3e5&&a<1e6){ const d=Math.hypot(i%c.W-c.W*0.45,(i/c.W|0)-c.H*0.55); if(d<bd){bd=d;best=i;} } }
      const t0=performance.now(); placeDam(best); const dt=performance.now()-t0;
      const r=S.active.result; return {best, dt, V:r.Vtrap, Vd:r.Vdam, e:r.efficiency, L:r.length, i0:r.i0, cl:r.crestLength, n:r.cells.length};
    }''')
    print('dam', info)
    # カメラを堰堤に寄せる
    pg.evaluate('''() => { const {S,camera,controls}=window.DamSight; const c=S.ctx; const i=S.active.idx;
      const x=(i%c.W)*c.cell, z=(i/c.W|0)*c.cell, y=(c.z[i]-S.meta.zmin)*1.3;
      controls.target.set(x,y,z); camera.position.set(x+350,y+450,z+550); controls.update(); }''')
    time.sleep(1.5)
    pg.screenshot(path=f'{out}/ui_2_dam.png')
    t0 = time.time()
    pg.evaluate('window.DamSight.runScan()')
    pg.wait_for_function('window.DamSight.S.scan !== null', timeout=120000)
    print('scan sec', round(time.time() - t0, 1), pg.evaluate('document.getElementById("chartInfo").textContent'))
    time.sleep(1)
    pg.screenshot(path=f'{out}/ui_3_scan.png')
    pg.evaluate('window.DamSight.setLayer("slope")'); time.sleep(1)
    pg.screenshot(path=f'{out}/ui_4_slope.png')
    # 比較に残す → 別の地点へ置く: 残した堰堤は動かず、編集中は 1 つだけ
    st = pg.evaluate('''() => { const {S, placeDam} = window.DamSight; const kept = S.active; document.getElementById('bAdd').click();
      const k0 = kept.idx; placeDam(S.best[0] ? S.best[0].dam : S.ctx.rec[k0]);
      placeDam(S.best[1] ? S.best[1].dam : S.ctx.rec[S.ctx.rec[k0]]);
      return { keptSame: kept.idx === k0, editing: S.dams.filter(d => !d.kept).length, n: S.dams.length }; }''')
    print('keep', st); assert st['keptSame'] and st['editing'] == 1
    # 透過型に切り替え、流入 40% の表示
    pg.select_option('#pType', 'open'); time.sleep(0.5)
    pg.evaluate('''() => { const e = document.getElementById('prog'); e.value = 40; e.dispatchEvent(new Event('input')); }'''); time.sleep(0.8)
    print('open', pg.evaluate('''() => { const r = window.DamSight.S.active.result; return {type: r.damType, V: r.Vtrap, cap: r.capture, fill: document.getElementById('fillTxt').textContent}; }'''))
    pg.screenshot(path=f'{out}/ui_5_open40.png')
    pg.select_option('#pType', 'closed'); time.sleep(0.5)
    print('closed', pg.evaluate('''() => { const r = window.DamSight.S.active.result; return {V: r.Vtrap, cap: r.capture, normal: r.Vnormal, warn: document.getElementById('rWarn').innerText}; }'''))
    pg.screenshot(path=f'{out}/ui_6_closed40.png')
    # おかしな入力: 計算を止め、CSV を押せなくする
    pg.evaluate("document.querySelectorAll('details').forEach(d => d.open = true)")
    pg.fill('#oRain', '-5'); time.sleep(0.3)
    bad = pg.evaluate('''() => ({ box: !document.getElementById('errBox').hidden, csv: document.getElementById('bCsv').disabled, txt: document.getElementById('errBox').innerText })''')
    print('invalid', bad); assert bad['box'] and bad['csv']
    pg.fill('#oRain', '300'); time.sleep(0.3)
    assert pg.evaluate('document.getElementById("errBox").hidden')
    pg.fill('#oRain', '300'); time.sleep(0.5)
    pg.evaluate("document.querySelectorAll('details').forEach(d => d.open = false)")
    pg.evaluate("document.getElementById('panel').scrollTop = 0")
    pg.click('#resultBody i.q'); time.sleep(0.3)
    pg.screenshot(path=f'{out}/ui_7_panel.png')
    print('\n'.join(logs[-20:]))
    assert not any('PAGEERROR' in l or l.startswith('error') for l in logs), logs
    b.close()
