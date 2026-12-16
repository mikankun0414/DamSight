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
    # 不透過型のたまる様子: 前半は ふだんの土砂 (灰色) が河床から、後半は土石流 (だいだい色)
    st = pg.evaluate('''async () => { const D = window.DamSight, d = D.S.active, e = document.getElementById('prog');
      const frame = () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
      const at = async (v) => { e.value = v; e.dispatchEvent(new Event('input')); await frame(); return { normal: !!d.normal, fill: !!d.fill, txt: document.getElementById('progHelp').textContent }; };
      const early = await at(10), late = await at(90); return { early, late }; }''')
    print('stages', st)
    assert st['early']['normal'] and not st['early']['fill'] and 'ふだん' in st['early']['txt']
    assert st['late']['normal'] and st['late']['fill']
    # 型式 4 種類と部分透過型の透過部の高さ、水通し: 堤体の見た目と体積
    ty = pg.evaluate('''async () => { const D = window.DamSight, sel = document.getElementById('pType'), out = {};
      const frame = () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
      for (const v of ['closed', 'partial', 'open', 'slit']) { sel.value = v; sel.dispatchEvent(new Event('change')); await frame();
        const d = D.S.active; out[v] = { type: d.result.damType, V: Math.round(d.result.Vtrap), meshes: d.body.children.length, Vdam: Math.round(d.result.Vdam) }; }
      sel.value = 'closed'; sel.dispatchEvent(new Event('change')); await frame();
      const nd = document.getElementById('pNd'); const v0 = D.S.active.result.Vdam;
      nd.value = 0; nd.dispatchEvent(new Event('input')); await frame(); const v1 = D.S.active.result.Vdam;
      nd.value = 2; nd.dispatchEvent(new Event('input')); await frame();
      return { types: out, wingVdam: v0, noWingVdam: v1 }; }''')
    print('types', ty)
    T = ty['types']
    assert T['partial']['type'] == 'partial' and T['slit']['type'] == 'open' and T['open']['meshes'] == 2
    assert T['closed']['V'] <= T['partial']['V'] <= T['open']['V']
    assert ty['wingVdam'] > ty['noWingVdam']
    # 袖まで積もったときの量: 計画の列の右に、ためられる量と下流へ出る量が並ぶ。水通しの深さ 0 では出ない
    wg = pg.evaluate('''async () => { const D = window.DamSight;
      const frame = () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
      const $ = (id) => document.getElementById(id), shown = (id) => $(id).offsetParent !== null;
      const read = () => { const d = D.S.active; return { wing: d.wing, plan: d.result.Vtrap, inflow: d.flow.inflow,
        V: shown('rVW') ? $('rVW').textContent : null, pass: shown('rPassW') ? $('rPassW').textContent : null, head: shown('rCols') }; };
      const on = read();
      const nd = $('pNd');
      nd.value = 0; nd.dispatchEvent(new Event('input')); await frame(); const off = read();
      nd.value = 2; nd.dispatchEvent(new Event('input')); await frame();
      return { on, off }; }''')
    print('wing', wg)
    on = wg['on']
    assert on['wing'] and on['wing']['problem'] is None, wg
    num = lambda t: int(t.replace(',', '').split()[0])
    assert on['head'] and on['wing']['V'] > on['plan']
    assert abs(num(on['V']) - on['wing']['V']) <= 1
    assert abs(num(on['pass']) - max(0, on['inflow'] - on['wing']['V'])) <= 1
    assert wg['off']['wing'] is None and not wg['off']['head'] and wg['off']['V'] is None and wg['off']['pass'] is None
    # 残した堰堤もまとめて計算: 上流の堰堤でとめた分が下流に来る量から引かれる
    pl = pg.evaluate('''() => { const D = window.DamSight, S = D.S, c = S.ctx;
      const cb = document.getElementById('planOn'); cb.checked = true; cb.dispatchEvent(new Event('change'));
      const r = S.dams.map(d => ({ idx: d.idx, inflow: d.flow.inflow, up: d.flow.upCaptured, out: d.out.error ? 0 : d.out.V, down: d.flow.down }));
      const box = document.getElementById('planBox'); const txt = box.innerText;
      cb.checked = false; cb.dispatchEvent(new Event('change'));
      return { r, txt, shown: !box.hidden, plan: S.plan }; }''')
    print('plan', pl['txt'].replace('\n', ' / '))
    for d in pl['r']:
        assert abs(d['inflow'] - max(0, d['out'] - d['up'])) < 1e-6
    assert pl['plan'] is None and '計画全体' in pl['txt']
    # 家を守れる場所: 家を指す → 探す → 1 位を押すとそこに置かれ、結果欄と同じ数字になる → 条件を変えると消える
    assert pg.evaluate('document.getElementById("bProtect").disabled'), '家を指す前は探せない'
    pr = pg.evaluate('''async () => { const D = window.DamSight, S = D.S, c = S.ctx;
      let home = S.dams[0].idx; for (let k = 0; k < 60 && c.rec[home] >= 0; k++) home = c.rec[home];
      D.setPoint('home', home);
      const ready = !document.getElementById('bProtect').disabled;
      const t0 = performance.now(); await D.runProtect(); const sec = (performance.now() - t0) / 1000;
      const p = S.prot, cards = [...document.querySelectorAll('#protOut .prot-card')];
      const out = { ready, sec, error: p.error, base: p.base, n: p.best.length, cards: cards.length, text: document.getElementById('protOut').innerText };
      if (cards.length) { cards[0].click(); const d = S.active, b = p.best[0];
        out.placed = d.idx === b.dam; out.sameIn = Math.abs(d.flow.inflow - b.inflow); out.sameV = Math.abs(d.result.Vtrap - b.Vtrap);
        out.kept = !!S.prot; }
      const h = document.getElementById('pH'), h0 = h.value; h.value = 7; h.dispatchEvent(new Event('input'));
      await new Promise((ok) => setTimeout(ok, 400));
      out.afterChange = { prot: S.prot === null, cards: document.querySelectorAll('#protOut .prot-card').length };
      h.value = h0; h.dispatchEvent(new Event('input')); await new Promise((ok) => setTimeout(ok, 400));
      return out; }''')
    print('protect', pr)
    assert pr['ready'] and pr['error'] is None and pr['n'] > 0 and pr['cards'] == pr['n'], pr
    assert pr['placed'] and pr['sameIn'] < 1 and pr['sameV'] < 1 and pr['kept'], pr
    assert '何もしなければ' in pr['text'] and '家へ' in pr['text']
    assert pr['afterChange'] == {'prot': True, 'cards': 0}, pr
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
