# -*- coding: utf-8 -*-
"""字體大小（2026-12-05）改前改後截圖比對與量字。獨立工具，不在 run.py 裡（要兩份 web/：改前一份、改後一份）。
用示範資料（server/dev/demo-seed.js，全部虛構）＋真後端；Playwright 截圖。
準備（資料夾路徑請放在專案外，名字含 demo）：
  DATA_DIR=<資料夾>/demodata DEMO_PASS=<密碼> node server/dev/demo-seed.js
  PURCHASE_NO_DOTENV=1 DATA_DIR=<資料夾>/demodata PORT=18794 WORKER=0 LOG_DIR=<資料夾>/logs node server/index.js
  DEMO_PASS=<密碼> python3 e2e/fz_shots.py shots <web目錄> <輸出目錄> <alone|embed> [fz]   # 截圖：1280、375 兩種寬；fz 不給＝網址不帶 fz
  python3 e2e/fz_shots.py diff <目錄A> <目錄B>                                              # 逐像素比對同名 png，印差異像素數
  DEMO_PASS=<密碼> python3 e2e/fz_shots.py check <web目錄>                                # 功能檢查：開頁三段、收訊息即時換、網址同步、亂值、列印、表格停 1.15
  DEMO_PASS=<密碼> python3 e2e/fz_shots.py measure <web目錄> <輸出目錄>                    # 嵌入模式三段 × 375／390／1280：整頁左右捲、字級倍率、列印、訊息
alone＝獨立網址（門市上傳頁、會計舊登入頁，永遠標準）；embed＝假管理系統（localhost:8777 以 route 模擬）用 iframe 嵌，比照真實用法。"""
import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

API_PORT = int(os.environ.get('FZ_API_PORT', '18794'))
API = 'http://localhost:%d/purchase/api' % API_PORT
PARENT = 'http://localhost:8777'       # 貨單網頁白名單裡的管理系統開發網址；只用 route 模擬，不開伺服器
PASS = os.environ.get('DEMO_PASS', '')
HERE = os.path.dirname(os.path.abspath(__file__))

# (名稱, 頁面, 帳號, hash, 進頁後要做的動作)
SCENES = [
    ('upload', 'upload.html', 'X01', '', None),
    ('review-list', 'review.html', 'acc-x', '#review', None),
    ('review-detail', 'review.html', 'acc-x', '#review', 'open-first'),
    ('review-detail-red', 'review.html', 'acc-x', '#review', 'open-edit'),
    ('confirmed-detail', 'review.html', 'acc-x', '#confirmed', 'open-first'),
    ('failed', 'review.html', 'acc-m', '#failed', 'open-first'),
    ('alerts', 'reports.html', 'acc-x', '#alerts', 'month10'),
    ('price', 'reports.html', 'acc-x', '#price', None),
    ('cost', 'reports.html', 'acc-x', '#cost', 'month10'),
    ('daily', 'reports.html', 'acc-x', '#daily', 'range10'),
    ('items', 'admin.html', 'admin', '#items', None),
    ('vendors', 'admin.html', 'admin', '#vendors', None),
    ('users', 'admin.html', 'admin', '#users', None),
    ('stores', 'admin.html', 'admin', '#stores', None),
]


def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close(); return p


def login(account):
    req = urllib.request.Request(API + '/login', data=json.dumps({'account': account, 'password': PASS}).encode(), headers={'Content-Type': 'application/json'})
    return json.loads(urllib.request.urlopen(req, timeout=10).read())['data']


FRAME = 'http://localhost:8795'      # 嵌入模式：貨單網頁的網址（用 route 供應 web/ 的檔案，不開伺服器；Chrome 不准 localhost 假頁面去載另一個 localhost 埠的 iframe）


class Web(object):
    """獨立網址：靜態伺服器 python http.server 綁 localhost 的空埠；結束時只停自己起的那個行程。embed＝True：不開伺服器，改由 route 供應（見 new_ctx）"""
    def __init__(self, root, embed=False):
        self.root = os.path.abspath(root)
        if embed:
            self.p = None; self.base = FRAME
            return
        self.port = free_port()
        self.p = subprocess.Popen([sys.executable, '-m', 'http.server', str(self.port), '--bind', '127.0.0.1', '--directory', root], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.base = 'http://localhost:%d' % self.port
        for _ in range(50):
            try:
                urllib.request.urlopen(self.base + '/upload.html', timeout=1); break
            except Exception:
                time.sleep(0.1)

    def close(self):
        if self.p:
            self.p.terminate(); self.p.wait(5)


def init_script(sessions, embed):
    """每個頁面載入前塞好登入狀態：獨立網址放 localStorage（key 依頁面角色），嵌入放 sessionStorage"""
    return ("(() => { try { const S = %s; const role = location.pathname.indexOf('upload') >= 0 ? 'store' : 'review';"
            "const d = S[role]; if (!d) return; const embed = %s;"
            "if (embed) { if (window.parent !== window) sessionStorage.setItem('purchase_embed_session', JSON.stringify(d)); }"
            "else localStorage.setItem('purchase_session_' + role, JSON.stringify(d)); } catch (e) {} })();") % (json.dumps(sessions), 'true' if embed else 'false')


def page_url(web, page, hash_, mode, fz):
    q = 'api=' + API
    if mode == 'embed':
        q = 'embed=dzy&' + q
        if fz is not None:
            q += '&fz=%s' % fz
    return '%s/%s?%s%s' % (web.base, page, q, hash_)


PARENT_HTML = '<!doctype html><meta charset=utf-8><title>假管理系統</title><body style="margin:0"><iframe id=f style="border:0;width:%dpx;height:%dpx;display:block" src="%s"></iframe></body>'


def open_scene(ctx, web, scene, w, mode, fz, h=860):
    """回 (page, frame)。embed：外層是假管理系統 localhost:8777，內層 iframe 載貨單網頁"""
    name, pg, acct, hash_, act = scene
    page = ctx.new_page()
    errs = []
    page.on('pageerror', lambda e: errs.append(str(e)))
    page.on('dialog', lambda d: d.dismiss())
    url = page_url(web, pg, hash_, mode, fz)
    if mode == 'embed':
        ctx.route(re.compile('^' + re.escape(PARENT) + '/'), lambda r: r.fulfill(status=200, headers={'Content-Type': 'text/html; charset=utf-8'},
                                                                                  body=PARENT_HTML % (w, h, url)))
        page.goto(PARENT + '/p.html')
        for _ in range(100):
            fr = next((f for f in page.frames if f.url.startswith(web.base)), None)
            if fr:
                break
            page.wait_for_timeout(100)
    else:
        page.goto(url)
        fr = page.main_frame
    for tries in range(3):      # 機器忙的時候偶爾整頁沒畫出來：重新載入再等（最多 3 次）
        try:
            fr.wait_for_selector('main, #app:not(.hidden), .page, .wrap', state='attached', timeout=15000)
            break
        except Exception:
            if tries == 2:
                raise
            page.reload()
            fr = page.main_frame if mode != 'embed' else next(f for f in page.frames if f.url.startswith(web.base))
    page.wait_for_timeout(1500)
    page._errs = errs
    return page, fr


def do_action(page, fr, act):
    if act in ('open-first', 'open-edit'):
        sel = '.item[data-id]'
        if not fr.locator(sel).count():
            return False
        fr.locator(sel).first.click()
        page.wait_for_timeout(3500)      # 等照片縮放到定位（不然兩次截圖會差幾千個像素）
        if act == 'open-edit':      # 改第一列的數量讓「數量×單價≠金額」變紅，拍紅色警示的樣子（只改畫面，不存檔）
            inp = fr.locator('.lcard .l3 input').first
            inp.fill('7'); inp.dispatch_event('input'); inp.dispatch_event('change')
            page.wait_for_timeout(600)
    if act == 'month10':      # 示範資料在 2026-10，預設的當月沒資料：改選 10 月（月份格式）
        fr.fill('#fMonth', '2026-10'); fr.dispatch_event('#fMonth', 'change'); page.wait_for_timeout(2500)
    if act == 'range10':
        fr.fill('#fFrom', '2026-10-01'); fr.fill('#fTo', '2026-10-31'); fr.dispatch_event('#fTo', 'change'); page.wait_for_timeout(2500)
    return True


def fit_height(page, fr, w, mode, cap=9000):
    page.mouse.move(page.viewport_size['width'] - 2, 2)      # 滑鼠移到右上角：免得停在左側欄上把它展開、或停在某一列上
    h = fr.evaluate("Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)")
    h = max(300, min(cap, int(h)))
    if mode == 'embed':
        page.set_viewport_size({'width': w, 'height': h + 4})
        page.evaluate("h => { document.getElementById('f').style.height = h + 'px'; }", h)
    else:
        page.set_viewport_size({'width': w, 'height': h})
    page.wait_for_timeout(500)


def serve_web(root):
    def h(route):
        pth = re.sub(r'[?#].*$', '', route.request.url[len(FRAME):]).lstrip('/') or 'index.html'
        f = os.path.normpath(os.path.join(root, pth))
        if not f.startswith(root) or not os.path.isfile(f):
            return route.fulfill(status=404, body='')
        ct = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png'}.get(os.path.splitext(f)[1], 'application/octet-stream')
        with open(f, 'rb') as fh:
            route.fulfill(status=200, headers={'Content-Type': ct}, body=fh.read())
    return h


def api_proxy(route):
    """嵌入模式：route 供應的頁面（localhost:8795）直接 fetch 本機後端會被 Chrome 的本機網路存取檢查擋掉，改由 Playwright 代為轉送"""
    req = route.request
    cors = {'Access-Control-Allow-Origin': req.headers.get('origin', '*'), 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'}
    if req.method == 'OPTIONS':
        return route.fulfill(status=204, headers=cors)
    r = route.fetch()
    route.fulfill(response=r, headers=dict(r.headers, **cors))


def new_ctx(browser, w, sessions, mode, web=None):
    ctx = browser.new_context(viewport={'width': w, 'height': 860}, timezone_id='Asia/Taipei')
    ctx.route(re.compile(r'^https?://(?!localhost|127\.0\.0\.1)'), lambda r: r.abort())      # 不連外（字型）
    if mode == 'embed':
        ctx.route(re.compile('^' + re.escape(FRAME) + '/'), serve_web(web.root))
        ctx.route(re.compile('^' + re.escape(API)), api_proxy)
    ctx.add_init_script(init_script(sessions, mode == 'embed'))
    return ctx


def cmd_shots(webroot, out, mode, fz):
    os.makedirs(out, exist_ok=True)
    sess = dict((a, login(a)) for a in ('acc-x', 'acc-m', 'admin', 'X01'))
    web = Web(webroot, mode == 'embed')
    n = 0
    try:
        with sync_playwright() as p:
            b = p.chromium.launch()
            for w in (1280, 375):
                for sc in SCENES:
                    if mode == 'embed' and sc[1] == 'upload.html':
                        continue          # 門市上傳頁不嵌進管理系統
                    S = {'store': sess['X01'], 'review': sess[sc[2]] if sc[2] != 'X01' else None}
                    for attempt in range(4):      # 機器忙的時候偶爾腳本沒載好、清單沒抓到：整個情境重來（最多 4 次）
                        ctx = new_ctx(b, w, S, mode, web)
                        print('  ', sc[0], w, flush=True)
                        page, fr = open_scene(ctx, web, sc, w, mode, fz)
                        ok = not page._errs and (not sc[4] or do_action(page, fr, sc[4]))
                        if ok and not page._errs:
                            break
                        ctx.close()
                        ok = False
                    if not ok:
                        print('做不出來，略過', sc[0], w, page._errs[:2]); continue
                    fit_height(page, fr, w, mode)
                    page.screenshot(path=os.path.join(out, '%s-%d.png' % (sc[0], w)))
                    n += 1
                    ctx.close()
            b.close()
    finally:
        web.close()
    print('截圖 %d 張 → %s' % (n, out))


def cmd_diff(a, b):
    from PIL import Image, ImageChops
    names = sorted(x for x in os.listdir(a) if x.endswith('.png'))
    bad = 0
    for n in names:
        pb = os.path.join(b, n)
        if not os.path.exists(pb):
            print('缺', n); bad += 1; continue
        ia, ib = Image.open(os.path.join(a, n)).convert('RGB'), Image.open(pb).convert('RGB')
        if ia.size != ib.size:
            print('尺寸不同', n, ia.size, ib.size); bad += 1; continue
        d = ImageChops.difference(ia, ib)
        if d.getbbox():
            px = [v for v in d.convert('L').getdata() if v]
            print('不同', n, '差異像素', len(px), '最大色差', max(px), '/255', 'bbox', d.getbbox()); bad += 1
    print('%d 張，差異 %d 張（0＝逐像素相同）' % (len(names), bad))
    return bad


MEASURE_JS = """() => {
  const out = []; const seen = new Set();
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
  while ((n = w.nextNode())) {
    const t = n.nodeValue.trim(); if (!t) continue;
    const el = n.parentElement; if (!el || seen.has(el)) continue;
    const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
    if (el.closest('script,style,noscript,option')) continue;
    seen.add(el);
    let path = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
    let p = el.parentElement, k = 0;
    while (p && k < 2 && p !== document.body) { path = p.tagName.toLowerCase() + (typeof p.className === 'string' && p.className ? '.' + p.className.trim().split(/\\s+/)[0] : '') + ' > ' + path; p = p.parentElement; k++; }
    out.push({ path, text: t.slice(0, 12), fs: parseFloat(cs.fontSize), inTbl: !!el.closest('table,svg.chart') });
  }
  return out;
}"""


def cmd_measure(webroot, out):
    os.makedirs(out, exist_ok=True)
    sess = dict((a, login(a)) for a in ('acc-x', 'acc-m', 'admin'))
    web = Web(webroot, True)
    rep = {'hscroll': [], 'unscaled': [], 'errors': [], 'compared': 0}
    per = {}
    try:
        with sync_playwright() as p:
            b = p.chromium.launch()
            for w in (375, 390, 1280):
                for fz in (1, 2, 3):
                    for sc in SCENES:
                        if sc[1] == 'upload.html':
                            continue
                        ctx = new_ctx(b, w, {'review': sess[sc[2]], 'store': None}, 'embed', web)
                        page, fr = open_scene(ctx, web, sc, w, 'embed', fz)
                        if sc[4] and not do_action(page, fr, sc[4]):
                            ctx.close(); continue
                        sw = fr.evaluate("[document.documentElement.scrollWidth, window.innerWidth]")
                        rep['hscroll'].append({'w': w, 'fz': fz, 'scene': sc[0], 'scrollWidth': sw[0], 'innerWidth': sw[1], 'ok': sw[0] <= sw[1] + 1})
                        if w == 1280:
                            per[(fz, sc[0])] = fr.evaluate(MEASURE_JS)
                        if page._errs:
                            rep['errors'].append([sc[0], w, fz, page._errs[:2]])
                        ctx.close()
            b.close()
    finally:
        web.close()
    ratio = {1: 1.0, 2: 1.15, 3: 1.3}
    for sc in sorted(set(k[1] for k in per)):
        base = per.get((1, sc))
        if not base:
            continue
        idx = dict((x['path'] + '|' + x['text'], x) for x in base)
        for fz in (2, 3):
            for x in per.get((fz, sc), []):
                b0 = idx.get(x['path'] + '|' + x['text'])
                if not b0:
                    continue
                want = b0['fs'] * (min(ratio[fz], 1.15) if x['inTbl'] else ratio[fz])
                rep['compared'] += 1
                if abs(x['fs'] - want) > 0.5:
                    rep['unscaled'].append({'scene': sc, 'fz': fz, 'path': x['path'], 'text': x['text'], 'base': b0['fs'], 'now': x['fs'], 'want': round(want, 2)})
    with open(os.path.join(out, 'measure.json'), 'w', encoding='utf-8') as fh:
        json.dump(rep, fh, ensure_ascii=False, indent=1)
    bad = [x for x in rep['hscroll'] if not x['ok']]
    print('整頁左右捲檢查 %d 項，超出 %d 項' % (len(rep['hscroll']), len(bad)))
    for x in bad[:40]:
        print('  橫捲', x)
    print('量字：比對 %d 個元素，字級不是 ×倍率（誤差 0.5px）的 %d 個' % (rep['compared'], len(rep['unscaled'])))
    seen = set()
    for x in rep['unscaled']:
        k = (x['scene'], x['path'], x['base'], x['now'])
        if k not in seen:
            seen.add(k); print('  沒跟著變', x)
    print('頁面錯誤', rep['errors'][:5])
    return 1 if (bad or rep['unscaled']) else 0


def cmd_check(webroot):
    """功能檢查（不截圖）：開頁 fz= 三段、收訊息即時換、網址同步、亂值當 1、不是父頁的訊息不理、列印固定標準、獨立網址帶 fz= 也不放大"""
    sess = login('acc-x')
    web = Web(webroot, True)
    web2 = Web(webroot, False)
    res = []

    def chk(label, ok, info=''):
        res.append(ok); print(('  ✔ ' if ok else '  ✖ ') + label + ('' if ok else '  ← %s' % (info,)))

    def body_px(fr):
        return fr.evaluate("parseFloat(getComputedStyle(document.body).fontSize)")
    try:
        with sync_playwright() as p:
            b = p.chromium.launch()
            sc = SCENES[1]
            for fz, want in ((None, 16.0), (1, 16.0), (2, 18.4), (3, 20.8), ('9', 16.0), ('abc', 16.0)):
                ctx = new_ctx(b, 1280, {'review': sess, 'store': None}, 'embed', web)
                page, fr = open_scene(ctx, web, sc, 1280, 'embed', fz)
                chk('①開頁帶 fz=%s → data-fz＝%s、body %spx' % (fz, fr.evaluate("document.documentElement.getAttribute('data-fz')"), want),
                    abs(body_px(fr) - want) < 0.01, body_px(fr))
                ctx.close()
            # 收訊息
            ctx = new_ctx(b, 1280, {'review': sess, 'store': None}, 'embed', web)
            page, fr = open_scene(ctx, web, sc, 1280, 'embed', 1)
            send = lambda m: page.evaluate("m => document.getElementById('f').contentWindow.postMessage(m, '%s')" % FRAME, m)
            send({'type': 'dzy-fz', 'fz': 3}); page.wait_for_timeout(300)
            chk('②收到 {type:dzy-fz, fz:3}：立刻放大到 20.8px、不重新載入', abs(body_px(fr) - 20.8) < 0.01 and fr.evaluate("performance.getEntriesByType('navigation').length") == 1, body_px(fr))
            chk('②b 網址的 fz= 跟著改成 3（跳頁、重新載入不會跳回舊的）', 'fz=3' in fr.evaluate("location.search"), fr.evaluate("location.search"))
            send({'type': 'dzy-fz', 'fz': 2, 'v': 1}); page.wait_for_timeout(300)
            chk('②c 帶 v:1 也收（→ 大 18.4px）', abs(body_px(fr) - 18.4) < 0.01, body_px(fr))
            send({'type': 'dzy-fz', 'fz': 1}); page.wait_for_timeout(300)
            chk('②d 回標準：16px、網址拿掉 fz=', abs(body_px(fr) - 16) < 0.01 and 'fz=' not in fr.evaluate("location.search"), fr.evaluate("location.search"))
            send({'type': 'dzy-fz', 'fz': 3}); page.wait_for_timeout(200)
            for bad in ({'type': 'dzy-fz', 'fz': 'x'}, {'type': 'dzy-fz', 'fz': 1.15}, {'type': 'dzy-fz', 'fz': {'a': 1}}, {'type': 'dzy-fz', 'fz': 2, 'v': 2}):
                send(bad); page.wait_for_timeout(200)
                exp = 20.8 if bad.get('v') == 2 else 16.0
                chk('③亂值 %s → %s' % (json.dumps(bad), '不理（維持特大）' if exp == 20.8 else '當標準'), abs(body_px(fr) - exp) < 0.01, body_px(fr))
                send({'type': 'dzy-fz', 'fz': 3}); page.wait_for_timeout(200)
            fr.evaluate("window.postMessage({type:'dzy-fz', fz:2}, '*')"); page.wait_for_timeout(300)
            chk('④不是父頁送來的訊息（iframe 自己對自己送）→ 不理', abs(body_px(fr) - 20.8) < 0.01, body_px(fr))
            # 列印
            page.emulate_media(media='print'); page.wait_for_timeout(300)
            chk('⑤列印固定標準：特大時 body 回 16px、表格字級同標準', abs(body_px(fr) - 16) < 0.01, body_px(fr))
            page.emulate_media(media='screen')
            ctx.close()
            # 表格停在 1.15
            ctx = new_ctx(b, 1280, {'review': sess, 'store': None}, 'embed', web)
            page, fr = open_scene(ctx, web, ('cost', 'reports.html', 'acc-x', '#cost', 'month10'), 1280, 'embed', 3)
            do_action(page, fr, 'month10')
            fr.wait_for_selector('td', state='attached', timeout=20000)
            td = fr.evaluate("(() => { const e = document.querySelector('td'); return e ? parseFloat(getComputedStyle(e).fontSize) : -1; })()")
            th = fr.evaluate("(() => { const e = document.querySelector('th'); return e ? parseFloat(getComputedStyle(e).fontSize) : -1; })()")
            chk('⑥特大：表格內文停在 ×1.15（18.4px）、表頭 .75rem×1.15＝13.8px', abs(td - 18.4) < 0.05 and abs(th - 13.8) < 0.05, (td, th))
            ctx.close()
            # 獨立網址帶 fz=3 不放大
            S = {'review': sess, 'store': None}
            ctx = new_ctx(b, 1280, S, 'alone')
            page = ctx.new_page(); page.goto('%s/review.html?api=%s&fz=3#review' % (web2.base, API)); page.wait_for_timeout(2500)
            chk('⑦獨立網址（沒嵌進管理系統）帶 fz=3 也維持標準 16px、不寫 data-fz', abs(page.evaluate("parseFloat(getComputedStyle(document.body).fontSize)") - 16) < 0.01 and page.evaluate("document.documentElement.getAttribute('data-fz')") is None)
            ctx.close()
            b.close()
    finally:
        web.close(); web2.close()
    print('共 %d 項，通過 %d，失敗 %d' % (len(res), sum(res), len(res) - sum(res)))
    return 0 if all(res) else 1


if __name__ == '__main__':
    c = sys.argv[1] if len(sys.argv) > 1 else ''
    if c == 'shots':
        cmd_shots(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5] if len(sys.argv) > 5 else None)
    elif c == 'diff':
        sys.exit(1 if cmd_diff(sys.argv[2], sys.argv[3]) else 0)
    elif c == 'check':
        sys.exit(cmd_check(sys.argv[2]))
    elif c == 'measure':
        sys.exit(cmd_measure(sys.argv[2], sys.argv[3]))
    else:
        print(__doc__); sys.exit(2)
