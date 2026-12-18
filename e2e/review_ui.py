#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""貨單核對新版版面（嵌入管理系統新外觀）的測試與截圖。後端、管理系統都用 Playwright route 模擬（不開任何伺服器、不連外、全虛構資料）。

  cd e2e && python3 review_ui.py check                      # 新版版面的行為檢查（篩選標籤、搜尋、只看有問題的、下一張、手寫說明、刪除列、手機兩層…）
  cd e2e && python3 review_ui.py shots OUT_DIR              # 1384／390／320 寬截圖＋橫向捲動檢查
  cd e2e && python3 review_ui.py flow OUT.json [--web DIR] [--ui new|old]
                                                            # 同一串動作（改一格存檔、入帳、退回、清空手寫說明、刪除列）並記下送給後端的請求，改版前後比對用

只改畫面：不改任何動作行為，所以 flow 在舊版（--web 指向改版前的 web/、--ui old）與新版（--ui new）送出的請求必須一樣。
"""
import json
import os
import re
import struct
import sys
import time
import zlib

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(os.path.dirname(HERE), 'web')
PARENT = 'http://localhost:8777'          # 管理系統白名單裡的本機來源（只靠 route 模擬，沒有真的開埠）
FRAME = 'http://localhost:18795'
API = 'http://localhost:18794/purchase/api'

fails = []
n_checks = 0


def check(label, ok, info=''):
    global n_checks
    n_checks += 1
    print(('  ✔ ' if ok else '  ✖ ') + label + ('' if ok else f'  ← {info}'))
    if not ok:
        fails.append(label)


# ───────────────────────── 假資料（全部虛構）─────────────────────────
def png(w=480, h=640):
    """一張淡粉紅、有橫線的假貨單照片（純 Python 產 PNG）。"""
    rows = []
    for y in range(h):
        line = (201, 168, 192) if y % 28 == 27 else (243, 217, 228)
        rows.append(b'\x00' + bytes(line) * w)
    raw = zlib.compress(b''.join(rows), 6)

    def chunk(t, d):
        c = struct.pack('>I', len(d)) + t + d
        return c + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', raw) + chunk(b'IEND', b'')


ITEMS = [{'id': i + 1, 'name': nm, 'category': '食材', 'base_unit': u, 'active': 1, 'brand_id': 'X'} for i, (nm, u) in enumerate(
    [('高麗菜', '斤'), ('小白菜', '斤'), ('豆芽菜', '斤'), ('金針菇', '包'), ('青江菜', '斤'), ('玉米筍', '斤'), ('杏鮑菇', '斤'), ('白蘿蔔', '斤')])]


def L(raw, qty, unit, price, amount, item=None, flags=(), checked=0):
    return {'raw_name': raw, 'qty': qty, 'unit': unit, 'unit_price': price, 'amount': amount, 'item_id': item, 'flags': list(flags), 'checked': checked}


def make_slips():
    S = {}

    def add(sid, status, store, vendor, date, total, flags, lines, **kw):
        d = {'id': sid, 'status': status, 'brand_id': 'X', 'store_id': store, 'store_name': store, 'store_code': store, 'vendor_id': None, 'vendor_name': vendor, 'vendor_name_raw': vendor,
             'doc_date': date, 'doc_no': kw.pop('doc_no', ''), 'total': total, 'flags': list(flags), 'uploaded_at': date + 'T01:00:00Z', 'confirmed_at': None, 'return_reason': kw.pop('return_reason', None),
             'error': None, 'photo_count': kw.pop('photos', 2), 'date_note': None, 'subtotal': kw.pop('subtotal', None), 'tax': kw.pop('tax', None), 'tax_included': 0, 'total_handwritten': kw.pop('thw', 0),
             'handwritten_note': kw.pop('hand', None), 'confirmed_by': None, 'ai_model': 'fake', 'ai_seconds': 1, 'attempts': 1, 'photos': [], 'lines': []}
        d.update(kw)
        for i, l in enumerate(lines):
            d['lines'].append(dict(l, id=None, seq=i + 1))
        S[sid] = d
        return d
    # ── 紅（不能入帳）：缺數字、加總對不上、有手寫說明 ──
    add('S20261207-0004', 'review', '測試一店', '測試蔬果行', '2026-12-07', 7681, ['SUM_MISMATCH', 'HANDWRITTEN', 'ITEM_UNMAPPED'], [
        L('高麗菜', None, '', None, 950), L('小白菜', None, '', None, 140), L('豆芽菜', 2, '斤', 35, 70, None, ['ITEM_UNMAPPED']), L('金針菇', 3, '包', 25, 75, None, ['ITEM_UNMAPPED']),
        L('青江菜', None, '', None, 320), L('玉米筍', 1, '斤', 90, 90, 6, [], 1), L('杏鮑菇', 2, '斤', 60, 120, 7, [], 1), L('白蘿蔔', 3, '斤', 20, 60, 8), L('紅蘿蔔', 2, '斤', 30, 60),
        L('地瓜葉', 1, '斤', 40, 40), L('空心菜', 2, '斤', 35, 70), L('韭菜', 1, '斤', 45, 45)], subtotal=224550, hand='總計由 224550 改為 7681', thw=1, doc_no='')
    add('S20261207-0015', 'review', '測試二店', '範例肉品', '2026-12-07', 5506, ['PRICE_MISSING'], [L('豬五花', 5, '斤', None, 1500), L('雞腿', 4, '斤', 120, 480)], doc_no='N-0015')
    add('S20261206-0011', 'review', '測試一店', '範例海產', '2026-12-06', 9320, ['AMOUNT_MISMATCH'], [L('白蝦', 4, '斤', 300, 1300, None), L('花枝', 3, '斤', 280, 840)], doc_no='N-0011')
    # ── 黃（要確認）──
    add('S20261207-0021', 'review', '測試二店', '大潤乾貨', '2026-12-07', 12840, ['ITEM_UNMAPPED'], [L('乾香菇', 6, '斤', 520, 3120, None, ['ITEM_UNMAPPED']), L('黑木耳', 3, '斤', 180, 540, 3)], doc_no='K-0021')
    add('S20261206-0018', 'review', '測試一店', '新樂調味', '2026-12-06', 835, ['UNIT_UNCONVERTED'], [L('醬油', 2, '瓶', 120, 240, 5, ['UNIT_UNCONVERTED']), L('米酒', 5, '瓶', 119, 595, 4)], doc_no='M-0018')
    add('S20261205-0030', 'review', '測試二店', '好鮮豆製', '2026-12-05', 2760, ['DATE_FIXED'], [L('豆腐', 20, '盒', 30, 600, 2), L('豆干', 18, '包', 120, 2160, 1)], doc_no='T-0030', date_note='日期讀不出，已補上拍照日')
    # ── 綠（可入帳）：沒旗標、數字對得起來、全部已打勾 ──
    add('S20261206-0009', 'review', '測試一店', '安心蔬果', '2026-12-06', 4250, [], [
        L('高麗菜', 20, '斤', 40, 800, 1, [], 1), L('小白菜', 15, '斤', 50, 750, 2, [], 1), L('豆芽菜', 10, '斤', 35, 350, 3, [], 1), L('金針菇', 20, '包', 25, 500, 4, [], 1),
        L('青江菜', 10, '斤', 80, 800, 5, [], 1), L('玉米筍', 5, '斤', 90, 450, 6, [], 1), L('杏鮑菇', 6, '斤', 100, 600, 7, [], 1)], doc_no='A-0009')
    add('S20261205-0007', 'review', '測試二店', '早安蔬菜', '2026-12-05', 1000, [], [L('白蘿蔔', 20, '斤', 25, 500, 8, [], 1), L('高麗菜', 10, '斤', 50, 500, 1, [], 1)], doc_no='B-0007')
    add('S20261204-0002', 'review', '測試一店', '安心蔬果', '2026-12-04', 630, [], [L('小白菜', 9, '斤', 70, 630, 2, [], 1)], doc_no='A-0002')
    # ── 退回、已入帳、辨識失敗 ──
    add('S20261203-0005', 'returned', '測試一店', '範例海產', '2026-12-03', 2100, [], [L('白蝦', 3, '斤', 300, 900, None), L('花枝', 4, '斤', 300, 1200)], return_reason='照片太糊，請重拍')
    add('S20261203-0006', 'returned', '測試二店', '測試蔬果行', '2026-12-03', 300, ['ITEM_UNMAPPED'], [L('高麗菜', 6, '斤', 50, 300)], return_reason='少拍一張')
    add('S20261202-0003', 'confirmed', '測試一店', '安心蔬果', '2026-12-02', 1500, [], [L('高麗菜', 10, '斤', 50, 500, 1, [], 1), L('小白菜', 10, '斤', 100, 1000, 2, [], 1)], confirmed_at='2026-12-02T09:00:00Z', confirmed_by='測試會計')
    add('S20261202-0004', 'confirmed', '測試二店', '早安蔬菜', '2026-12-02', 800, [], [L('白蘿蔔', 20, '斤', 40, 800, 8, [], 1)], confirmed_at='2026-12-02T09:30:00Z', confirmed_by='測試會計')
    add('S20261201-0001', 'failed', '測試一店', None, '2026-12-01', None, [], [], error='模型回傳不是合法 JSON', photos=1)
    return S


SUMMARY_KEYS = ['id', 'status', 'brand_id', 'store_id', 'store_code', 'store_name', 'vendor_id', 'vendor_name', 'vendor_name_raw', 'doc_date', 'doc_no', 'total', 'flags', 'uploaded_at', 'confirmed_at', 'return_reason', 'error', 'photo_count']


class FakeApi:
    def __init__(self, role='accountant'):
        self.slips = make_slips()
        self.log = []                    # 送給後端的請求：(方法, 路徑含查詢, body)
        self.valid = set()
        self.role = role
        self.photo = png()

    def cors(self):
        return {'Access-Control-Allow-Origin': FRAME, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS'}

    def handle(self, route):
        req = route.request
        cors = self.cors()
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=cors)
        full = req.url[len(API):]
        path = re.sub(r'\?.*$', '', full)
        body = None
        if req.post_data:
            try:
                body = json.loads(req.post_data)
            except Exception:
                body = req.post_data
        if path == '/sso':
            body = None      # 入場券每次隨機，不記
        if path != '/logout':
            self.log.append((req.method, full, body))

        def send(obj, status=200):
            route.fulfill(status=status, headers=dict(cors, **{'Content-Type': 'application/json'}), body=json.dumps(obj, ensure_ascii=False))
        if path == '/sso':
            tok = os.urandom(32).hex()
            self.valid.add(tok)
            return send({'ok': True, 'data': {'token': tok, 'expires_at': '2099-01-01T00:00:00Z', 'role': self.role, 'must_change_password': False, 'name': '測試會計甲', 'brand': 'X', 'brand_id': 'X',
                                              'brands': [{'id': 'X', 'name': '測試品牌'}], 'store_id': None, 'store': None, 'embed': True}})
        if path == '/logout':
            return send({'ok': True, 'data': {}})
        m = re.match(r'^/photos/([^/]+)/(\d+)$', path)
        if m:
            return route.fulfill(status=200, headers=dict(cors, **{'Content-Type': 'image/png'}), body=self.photo)
        if path == '/review':
            st = (re.search(r'status=(\w+)', full) or [None, 'review'])[1]
            rows = [{k: s[k] for k in SUMMARY_KEYS} for s in self.slips.values() if s['status'] == st]
            return send({'ok': True, 'data': rows})
        m = re.match(r'^/slips/([^/]+)(?:/(\w+))?$', path)
        if m:
            sid, act = m.group(1), m.group(2)
            s = self.slips.get(sid)
            if not s:
                return send({'ok': False, 'error': 'NOT_FOUND', 'message': '找不到這張貨單'}, 404)
            if req.method == 'GET' and not act:
                return send({'ok': True, 'data': s})
            if req.method == 'PUT':
                for k in ('vendor_name', 'doc_date', 'doc_no', 'total', 'subtotal', 'tax', 'tax_included', 'handwritten_note'):
                    s[k] = body.get(k)
                s['lines'] = [dict(l, flags=[], id=l.get('id') or 1000 + i) for i, l in enumerate(body['lines'])]
                if not (body.get('handwritten_note') or '').strip():
                    s['flags'] = [f for f in s['flags'] if f != 'HANDWRITTEN']
                return send({'ok': True, 'data': s})
            if req.method == 'POST' and act in ('confirm', 'return', 'retry', 'reopen', 'unconfirm'):
                s['status'] = {'confirm': 'confirmed', 'return': 'returned', 'retry': 'queued', 'reopen': 'review', 'unconfirm': 'review'}[act]
                if act == 'return':
                    s['return_reason'] = (body or {}).get('reason')
                return send({'ok': True, 'data': s})
        if path == '/items':
            q = (re.search(r'[?&]q=([^&]*)', full) or [None, ''])[1]
            from urllib.parse import unquote
            q = unquote(q)
            return send({'ok': True, 'data': [i for i in ITEMS if not q or q in i['name']]})
        if path == '/items/suggest':
            return send({'ok': True, 'data': [{'id': 1, 'name': '高麗菜'}, {'id': 2, 'name': '小白菜'}]})
        if path == '/alerts':
            return send({'ok': True, 'data': [
                {'created_at': '2026-12-07T03:10:00Z', 'item': '高麗菜', 'vendor': '測試蔬果行', 'store': '測試一店', 'prev_price': 32, 'new_price': 41, 'direction': 'up', 'pct': 28.1, 'slip_id': 'S20261207-0004'},
                {'created_at': '2026-12-06T02:20:00Z', 'item': '豬五花', 'vendor': '範例肉品', 'store': '測試二店', 'prev_price': 210, 'new_price': 196, 'direction': 'down', 'pct': 6.7, 'slip_id': 'S20261206-0011'}]})
        if path == '/stores':
            return send({'ok': True, 'data': [{'id': 1, 'name': '測試一店', 'code': 'T1', 'brand_id': 'X'}, {'id': 2, 'name': '測試二店', 'code': 'T2', 'brand_id': 'X'}]})
        if path == '/vendors':
            return send({'ok': True, 'data': [{'id': 1, 'name': '安心蔬果', 'brand_id': 'X'}]})
        return send({'ok': True, 'data': []})


PARENT_HTML = """<!doctype html><meta charset=utf-8><title>假管理系統</title>
<style>body{margin:0;background:#f5f5f7;font-family:-apple-system,sans-serif}
.side{position:fixed;left:0;top:0;bottom:0;width:218px;background:#f0f0f3;border-right:1px solid #d2d2d7}
.main{margin-left:218px;padding:16px 24px}h1{margin:0 0 6px;font-size:24px}
.tabs{height:34px;border-bottom:1px solid #d2d2d7;margin:0 -24px 12px;padding:0 24px;color:#6e6e73}
iframe{display:block;width:100%%;height:calc(100dvh - 190px);min-height:520px;border:1px solid #e5e5ea;border-radius:12px;background:#fff}
@media(max-width:860px){.side{display:none}.main{margin-left:0;padding:12px}.tabs{margin:0 -12px 8px;padding:0 12px}}</style>
<div class=side></div><div class=main><h1>貨單核對</h1><div class=tabs>待核對 ｜ 已入帳 ｜ 辨識失敗 ｜ 價格提醒</div>
<iframe id=f src="%s"></iframe></div>
<script>
window.navMsgs = [];
window.addEventListener('message', function (e) {
  var f = document.getElementById('f');
  if (e.source !== f.contentWindow || !e.data) return;
  if (e.data.type === 'dzy-purchase-nav') { window.navMsgs.push(e.data); return; }
  if (e.data.type !== 'dzy-purchase-ready') return;
  var t = ''; for (var i = 0; i < 64; i++) t += '0123456789abcdef'[Math.floor(Math.random() * 16)];
  f.contentWindow.postMessage({ type: 'dzy-purchase-sso', v: 1, ticket: t }, '%s');
});
</script>"""


def serve_web(webdir):
    def h(route):
        p = re.sub(r'\?.*$', '', route.request.url[len(FRAME):]).lstrip('/') or 'index.html'
        f = os.path.normpath(os.path.join(webdir, p))
        if not f.startswith(webdir) or not os.path.isfile(f):
            return route.fulfill(status=404, body='')
        ct = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png'}.get(os.path.splitext(f)[1], 'application/octet-stream')
        with open(f, 'rb') as fh:
            route.fulfill(status=200, headers={'Content-Type': ct}, body=fh.read())
    return h


class Env:
    def __init__(self, pw, web=WEB, ui='new', vw=1384, vh=860, fz=1, role='accountant', hash_='review', page_='review.html'):
        self.fake = FakeApi(role)
        self.browser = pw.chromium.launch()
        self.ctx = self.browser.new_context(viewport={'width': vw, 'height': vh})
        self.ctx.route(re.compile(r'^https?://(?!localhost)'), lambda r: r.abort())      # 不連外（字型等）
        self.ctx.route(re.compile('^' + re.escape(API)), self.fake.handle)
        self.ctx.route(re.compile('^' + re.escape(FRAME) + '/'), serve_web(web))
        src = f'{FRAME}/{page_}?embed=dzy&api={API}' + ('&ui=new' if ui == 'new' else '') + (f'&fz={fz}' if fz != 1 else '') + '#' + hash_
        self.ctx.route(re.compile('^' + re.escape(PARENT) + '/'), lambda r: r.fulfill(status=200, headers={'Content-Type': 'text/html; charset=utf-8'}, body=PARENT_HTML % (src, FRAME)))
        self.page = self.ctx.new_page()
        self.dialogs = []
        self.prompt_text = '照片不清楚，請重拍'

        def on_dialog(d):
            self.dialogs.append((d.type, d.message))
            d.accept(self.prompt_text if d.type == 'prompt' else None)
        self.page.on('dialog', on_dialog)
        self.page.goto(PARENT + '/p.html')
        self.f = self.frame()
        if page_ == 'review.html':
            self.f.wait_for_function("()=>{const a=document.getElementById('app');return a&&!a.classList.contains('hidden')&&document.getElementById('list')&&document.getElementById('list').children.length>0}", timeout=15000)
        else:
            self.f.wait_for_function("()=>{const a=document.getElementById('app');return a&&!a.classList.contains('hidden')&&document.querySelector('#body table')}", timeout=15000)
        self.page.wait_for_timeout(300)

    def frame(self):
        for _ in range(100):
            f = [x for x in self.page.frames if x.url.startswith(FRAME)]
            if f:
                return f[0]
            self.page.wait_for_timeout(100)
        raise RuntimeError('iframe 沒出現')

    def close(self):
        self.browser.close()


def open_slip(env, sid):
    env.f.click(f'#list .item[data-id="{sid}"]')
    env.f.wait_for_function("(id)=>{const h=document.querySelector('#work h2');return h&&h.textContent===id}", arg=sid, timeout=15000)
    env.page.wait_for_timeout(300)


def no_hscroll(env, label):
    r = env.page.evaluate("()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth]")
    r2 = env.f.evaluate("()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth,document.body.scrollWidth]")
    check(f'{label}：外層與 iframe 內都不能橫向捲動（scrollWidth<=clientWidth）{r}／{r2[:2]}', r[0] <= r[1] and r2[0] <= r2[1], f'{r} {r2}')


# ───────────────────────── check：新版版面行為 ─────────────────────────
def cmd_check():
    with sync_playwright() as pw:
        env = Env(pw)
        f, page = env.f, env.page
        # 1 共用頂部：沒有內頁大標題與說明小字，直接一排工具列
        top = f.evaluate("()=>{const t=document.querySelector('.topbar');return {h1:!!t.querySelector('h1'),sub:!!t.querySelector('.sub'),txt:t.innerText,seg:[...t.querySelectorAll('#esub button')].map(b=>b.textContent),store:!!t.querySelector('#fStore'),search:!!t.querySelector('#fSearch'),reload:!!t.querySelector('#reload'),h:t.getBoundingClientRect().height}}")
        check('嵌入：頂部沒有 h1、沒有「貨單辨識系統」說明小字', not top['h1'] and not top['sub'] and '貨單辨識系統' not in top['txt'] and '用管理系統帳號自動登入' not in top['txt'], top['txt'])
        check('嵌入：頂部一排＝門市下拉＋搜尋＋重新整理小圖示（左）、待核對／退回分段按鈕（右）', top['store'] and top['search'] and top['reload'] and top['seg'] == ['待核對', '退回'], top)
        check('嵌入：頂部列高度只有一排（<=72px）', top['h'] <= 72, top['h'])
        bg = f.evaluate("()=>[getComputedStyle(document.querySelector('#esub button[aria-selected=true]')).backgroundColor,getComputedStyle(document.documentElement).getPropertyValue('--brand').trim(),getComputedStyle(document.querySelector('.rvtool select')).fontFamily]")
        check('嵌入新外觀：品牌色 --brand 是管理系統藍 #0066cc（不是黃色膠囊）', bg[1] == '#0066cc', bg)
        mono = f.evaluate("()=>{const e=document.querySelector('.item .am');return getComputedStyle(e).fontFamily}")
        check('金額不用等寬字型', 'Space Mono' not in mono and 'monospace' not in mono.lower(), mono)
        # 3 三欄
        cols = f.evaluate("()=>{const r=s=>{const e=document.querySelector(s);return e?e.getBoundingClientRect().width:0};return [r('.lside'),r('.photo'),r('.detail')]}")
        check('未選單時：左清單 270px', abs(cols[0] - 270) < 1, cols)
        open_slip(env, 'S20261207-0004')
        cols = f.evaluate("()=>{const r=s=>{const e=document.querySelector(s);return e?e.getBoundingClientRect().width:0};return [r('.lside'),r('.photo'),r('.detail')]}")
        check('三欄：左清單 270px、右核對面板 420px、中間照片吃剩下的', abs(cols[0] - 270) < 1 and abs(cols[2] - 420) < 1 and cols[1] > 300, cols)
        sc = f.evaluate("()=>({docH:document.documentElement.scrollHeight,winH:innerHeight,list:document.getElementById('list').scrollHeight>document.getElementById('list').clientHeight,ds:document.querySelector('.dscroll').scrollHeight>document.querySelector('.dscroll').clientHeight,bodyOv:getComputedStyle(document.body).overflow})")
        check('整頁不捲、清單與核對面板各自捲（頁高＝視窗高；.dscroll 內容比框高）', sc['docH'] <= sc['winH'] and sc['ds'], sc)
        no_hscroll(env, '桌機 1384')
        # 4 清單：篩選標籤
        chips = f.evaluate("()=>[...document.querySelectorAll('#chips .chip')].map(b=>b.id+':'+b.textContent.trim())")
        check('清單頂端：全部／不能入帳／要確認／可入帳四個標籤與張數', chips == ['chip_all:全部 9', 'chip_r:不能入帳 3', 'chip_y:要確認 3', 'chip_g:可入帳 3'], chips)
        f.click('#chip_r')
        rows = f.evaluate("()=>[...document.querySelectorAll('#list .item[data-id]')].map(e=>[e.dataset.id,e.querySelector('.d').className])")
        check('按「不能入帳」：只剩紅點的 3 張', len(rows) == 3 and all('d-r' in r[1] for r in rows), rows)
        f.click('#chip_y')
        rows = f.evaluate("()=>[...document.querySelectorAll('#list .item[data-id]')].map(e=>e.querySelector('.d').className)")
        check('按「要確認」：3 張黃點', len(rows) == 3 and all('d-y' in r for r in rows), rows)
        f.click('#chip_g')
        rows = f.evaluate("()=>[...document.querySelectorAll('#list .item[data-id]')].map(e=>e.querySelector('.d').className)")
        check('按「可入帳」：3 張綠點', len(rows) == 3, rows)
        f.click('#chip_all')
        # 搜尋（廠商、單號、金額）
        f.fill('#fSearch', '安心')
        ids = f.evaluate("()=>[...document.querySelectorAll('#list .item[data-id]')].map(e=>e.dataset.id)")
        check('搜尋廠商「安心」：只剩該廠商的單', ids == ['S20261206-0009', 'S20261204-0002'], ids)
        f.fill('#fSearch', '7681')
        ids = f.evaluate("()=>[...document.querySelectorAll('#list .item[data-id]')].map(e=>e.dataset.id)")
        check('搜尋金額「7681」', ids == ['S20261207-0004'], ids)
        f.fill('#fSearch', 'N-0015')
        ids = f.evaluate("()=>[...document.querySelectorAll('#list .item[data-id]')].map(e=>e.dataset.id)")
        check('搜尋單號「N-0015」', ids == ['S20261207-0015'], ids)
        f.fill('#fSearch', '')
        f.select_option('#fStore', '測試二店')
        ids = f.evaluate("()=>[...document.querySelectorAll('#list .item[data-id]')].map(e=>e.dataset.id)")
        check('門市下拉：只剩該店的單', ids == ['S20261207-0015', 'S20261207-0021', 'S20261205-0030', 'S20261205-0007'], ids)
        f.select_option('#fStore', '')
        # 列內容
        row = f.evaluate("()=>{const e=document.querySelector('#list .item[data-id=\"S20261207-0004\"]');return {sel:e.classList.contains('sel'),vn:e.querySelector('.vn').textContent,am:e.querySelector('.am').textContent,sm:e.querySelector('.sb').textContent,bg:getComputedStyle(e).backgroundColor,bl:getComputedStyle(e).borderLeftColor}}")
        check('清單每列：廠商、金額靠右、「門市・日期・單號」小字；選中列藍底＋左藍線', row['sel'] and row['vn'] == '測試蔬果行' and row['am'] == '$7,681' and row['sm'] == '測試一店・12/07・S20261207-0004' and row['bl'] == 'rgb(0, 113, 227)', row)
        # 5 照片
        ph = f.evaluate("()=>{const p=document.querySelector('.photo');const t=document.querySelector('#vtools').getBoundingClientRect(),r=p.getBoundingClientRect();return {bg:getComputedStyle(document.querySelector('#viewer')).backgroundColor,left:t.left-r.left,bottom:r.bottom-t.bottom,btns:[...document.querySelectorAll('#vtools button')].map(b=>b.textContent)}}")
        check('照片：深色底、放大／縮小／符合視窗／第幾張浮在左下角', ph['bg'] == 'rgb(42, 42, 45)' and ph['left'] < 20 and ph['bottom'] < 20 and ph['btns'] == ['第1張', '第2張', '放大＋', '縮小－', '符合視窗'], ph)
        # 6 面板：標題列、對帳卡、欄位
        head = f.evaluate("()=>({h2:document.querySelector('.ph h2').textContent,badge:document.getElementById('stBadge').textContent,pos:document.getElementById('posTxt').textContent,sum:document.getElementById('sum').innerText.replace(/\\s+/g,' '),cls:document.getElementById('sum').className})")
        check('標題列：單號＋狀態標籤「不能入帳」＋「1 / 9」', head['h2'] == 'S20261207-0004' and head['badge'] == '不能入帳' and head['pos'] == '1 / 9', head)
        check('對帳卡：單上總額／品項加總／相差三個數字＋白話建議（紅）', '單上總額 7,681' in head['sum'] and '品項加總 ' in head['sum'] and '相差' in head['sum'] and 'bad' in head['cls'], head['sum'])
        fg = f.evaluate("()=>{const g=document.querySelector('.fg');const cs=getComputedStyle(g).gridTemplateColumns.split(' ').length;const ids=['f_vendor','f_date','f_no','f_subtotal','f_tax','f_total'].map(i=>Math.round(document.getElementById(i).getBoundingClientRect().top));return {cs,ids,taxinc:document.querySelector('.taxinc').getBoundingClientRect().top>ids[5]}}")
        check('欄位：廠商、日期、單號／未稅合計、稅額、總額＝3 欄兩列，「品項金額已含稅」在欄位下面', fg['cs'] == 3 and fg['ids'][0] == fg['ids'][1] == fg['ids'][2] and fg['ids'][3] == fg['ids'][4] == fg['ids'][5] and fg['ids'][3] > fg['ids'][0] and fg['taxinc'], fg)
        # 手寫說明
        hw = f.evaluate("()=>({txt:document.getElementById('hwText').textContent,inputHidden:document.getElementById('hwEdit').classList.contains('hidden'),h:document.getElementById('hw').getBoundingClientRect().height})")
        check('手寫說明：一行黃色提示（輸入框先收著）', hw['txt'].startswith('✎ 手寫說明：') and hw['inputHidden'] and hw['h'] < 50, hw)
        f.click('#handEdit')
        check('點「編輯」：展開輸入框', not f.evaluate("()=>document.getElementById('hwEdit').classList.contains('hidden')") and f.is_visible('#f_hand'))
        f.fill('#f_hand', '')
        hw = f.evaluate("()=>({txt:document.getElementById('hwText').textContent,btn:document.getElementById('handEdit').textContent})")
        check('清空手寫說明：黃色提示收掉、按鈕變「收起」', hw['txt'] == '' and hw['btn'] == '收起', hw)
        f.click('#handEdit')
        check('再按「收起」：輸入框收回', f.evaluate("()=>document.getElementById('hwEdit').classList.contains('hidden')"))
        # 品項：標題＋標籤＋只看有問題的
        ih = f.evaluate("()=>({all:document.getElementById('cntAll').textContent,bad:document.getElementById('cntBad').textContent,unm:document.getElementById('cntUnm').textContent,rows:document.querySelectorAll('#tb .lcard').length,vis:[...document.querySelectorAll('#tb .lcard')].filter(e=>e.offsetParent).length})")
        check('品項標題「品項 12 列」＋「3 列沒填完」＋「9 列品名沒對到」', ih['all'] == '品項 12 列' and ih['bad'] == '3 列沒填完' and ih['unm'] == '9 列品名沒對到', ih)
        f.click('#onlyBad')
        vis = f.evaluate("()=>[...document.querySelectorAll('#tb .lcard')].filter(e=>e.offsetParent).length")
        check('只看有問題的：只剩有問題的列（沒填、對不起來、品名沒對到、黃旗）', 0 < vis < 12, vis)
        check('只看有問題的：按鈕呈按下狀態（aria-pressed）', f.get_attribute('#onlyBad', 'aria-pressed') == 'true')
        f.click('#onlyBad')
        vis = f.evaluate("()=>[...document.querySelectorAll('#tb .lcard')].filter(e=>e.offsetParent).length")
        check('再按一次：12 列全部回來', vis == 12, vis)
        # 格子顏色與原因
        cell = f.evaluate("()=>{const r=document.getElementById('r0');const q=r.querySelector('[data-k=qty]');const it=document.getElementById('r2').querySelector('[data-k=item]');return {qx:q.classList.contains('x'),qb:getComputedStyle(q).borderColor,qt:q.title,iy:it.classList.contains('y'),ib:getComputedStyle(it).backgroundColor,why:r.querySelector('[data-why]').innerText.length>0,whyOp:getComputedStyle(r.querySelector('[data-why]')).opacity}}")
        check('沒填的格子淡紅框、品名沒對到淡黃框；原因預設看不到（opacity 0）但文字還在', cell['qx'] and cell['iy'] and cell['why'] and cell['whyOp'] == '0', cell)
        f.hover('#r0 [data-k=qty]')
        op = f.evaluate("()=>getComputedStyle(document.querySelector('#r0 [data-why]')).opacity")
        check('滑過有問題的格子：浮出該列原因', op == '1', op)
        # 刪除 ×
        xo = f.evaluate("()=>getComputedStyle(document.querySelector('#r11 .xdel')).opacity")
        check('刪除 ×：沒滑過時看不到', xo == '0', xo)
        f.hover('#r11')
        xo = f.evaluate("()=>getComputedStyle(document.querySelector('#r11 .xdel')).opacity")
        check('刪除 ×：滑到該列才出現', xo == '1', xo)
        f.click('#r11 [data-del="11"]')
        n = f.evaluate("()=>document.querySelectorAll('#tb .lcard').length")
        check('按 ×：刪掉那一列（12→11）、品項標題同步', n == 11 and f.inner_text('#cntAll') == '品項 11 列', n)
        # 動作列
        act = f.evaluate("()=>({btns:[...document.querySelectorAll('#actions button')].map(b=>b.id),note:document.getElementById('note').innerText,dis:document.getElementById('confirmBtn').disabled,foot:document.querySelector('.dfoot').getBoundingClientRect().bottom<=innerHeight})")
        check('底部動作列：退回重拍｜一句提示｜儲存｜入帳（不能入帳時灰色、不能按）', act['btns'] == ['returnBtn', 'saveBtn', 'confirmBtn'] and act['dis'] and act['note'].endswith('補好才能入帳') and act['foot'], act)
        # 下一張／上一張
        f.click('#nextSlip')
        f.wait_for_function("()=>document.querySelector('#work h2').textContent==='S20261207-0015'")
        check('「›」下一張：換到清單的第 2 張，位置顯示「2 / 9」', f.inner_text('#posTxt') == '2 / 9', f.inner_text('#posTxt'))
        f.click('#prevSlip')
        f.wait_for_function("()=>document.querySelector('#work h2').textContent==='S20261207-0004'")
        check('「‹」上一張：回第 1 張，第 1 張時「‹」不能按', f.is_disabled('#prevSlip'))
        # 可入帳的單
        open_slip(env, 'S20261206-0009')
        g = f.evaluate("()=>({badge:document.getElementById('stBadge').textContent,cls:document.getElementById('sum').className,adv:document.querySelector('#sum .adv').textContent,dis:document.getElementById('confirmBtn').disabled,note:document.getElementById('note').innerText})")
        check('可入帳的單：標籤「可入帳」、對帳卡綠色「對得起來」、入帳鈕可按', g['badge'] == '可入帳' and 'good' in g['cls'] and g['adv'] == '對得起來' and not g['dis'], g)
        # 退回分頁
        f.click('#esub button[data-sub=returned]')
        f.wait_for_function("()=>document.querySelectorAll('#list .item[data-id]').length===2")
        ch = f.evaluate("()=>document.getElementById('chips').classList.contains('hidden')")
        check('退回分頁：套同一套清單；三色標籤只在待核對出現', ch)
        open_slip(env, 'S20261203-0005')
        r = f.evaluate("()=>({badge:document.getElementById('stBadge').textContent,btn:[...document.querySelectorAll('#actions button')].map(b=>b.id),why:document.querySelector('#work .msg.err')?document.querySelector('#work .msg.err').textContent:''})")
        check('退回的單：狀態標籤「退回重拍」、只有「重新開放」、顯示退回原因', r['badge'] == '退回重拍' and r['btn'] == ['reopenBtn'] and '照片太糊' in r['why'], r)
        no_hscroll(env, '退回分頁 1384')
        f.click('#esub button[data-sub=review]')
        f.wait_for_function("()=>document.querySelectorAll('#list .item[data-id]').length===9")
        env.close()

        # 手機：兩層
        for vw in (390, 320):
            env = Env(pw, vw=vw, vh=780)
            f, page = env.f, env.page
            st = f.evaluate("()=>({lside:getComputedStyle(document.querySelector('.lside')).display,work:getComputedStyle(document.getElementById('work')).display,note:document.querySelector('.mnote').innerText,chips:document.querySelectorAll('#chips .chip').length,search:!!document.getElementById('fSearch').offsetParent})")
            check(f'手機 {vw}：先只看清單（搜尋＋篩選標籤＋卡片），註明逐列核對建議用電腦', st['lside'] != 'none' and st['work'] == 'none' and st['chips'] == 4 and st['search'] and '逐列核對建議用電腦' in st['note'], st)
            no_hscroll(env, f'手機 {vw} 清單')
            ph = f.evaluate("()=>{const i=document.getElementById('fSearch'),c=document.createElement('canvas').getContext('2d'),cs=getComputedStyle(i);c.font=cs.fontSize+' '+cs.fontFamily;return {ph:i.placeholder,w:i.clientWidth,tw:c.measureText(i.placeholder).width}}")
            check(f'手機 {vw}：搜尋框提示字不被截（提示「{ph["ph"]}」寬 {ph["tw"]:.0f} <= 框 {ph["w"]}）', ph['tw'] <= ph['w'] - 8, ph)
            open_slip(env, 'S20261207-0004')
            st = f.evaluate("()=>({lside:getComputedStyle(document.querySelector('.lside')).display,work:getComputedStyle(document.getElementById('work')).display,back:!!document.getElementById('backList').offsetParent})")
            check(f'手機 {vw}：點進去變成照片＋核對面板，有「‹ 清單」', st['lside'] == 'none' and st['work'] != 'none' and st['back'], st)
            no_hscroll(env, f'手機 {vw} 單張')
            th = f.evaluate("()=>{const h=document.querySelector('.ph h2');return {txt:h.textContent,full:h.scrollWidth<=h.clientWidth,lines:Math.round(h.getBoundingClientRect().height/parseFloat(getComputedStyle(h).lineHeight||20))}}")
            check(f'手機 {vw}：單張標題的單號完整可讀（不被「…」截掉）{th["txt"]}', th['full'] and '…' not in th['txt'], th)
            ov = f.evaluate("()=>[...document.querySelectorAll('#work *')].filter(e=>e.offsetParent&&e.getBoundingClientRect().right>innerWidth+1).map(e=>e.tagName+'.'+e.className).slice(0,5)")
            check(f'手機 {vw}：核對面板裡沒有元素超出螢幕右緣', not ov, ov)
            fb = f.evaluate("()=>{const d=document.querySelector('.dfoot').getBoundingClientRect();return [d.bottom,innerHeight]}")
            check(f'手機 {vw}：底部動作列在視窗內（不被截掉）', fb[0] <= fb[1] + 1, fb)
            tap = f.evaluate("()=>[...document.querySelectorAll('#r0 input:not([type=checkbox]),#r0 .xdel')].filter(e=>e.offsetParent).map(e=>Math.round(e.getBoundingClientRect().height))")
            check(f'手機 {vw}：品項列的輸入欄高度 >= 34px（點得到）', tap and min(tap) >= 34, tap)
            f.click('#backList')
            check(f'手機 {vw}：按「‹ 清單」回到清單', f.evaluate("()=>getComputedStyle(document.querySelector('.lside')).display!=='none'"))
            env.close()
    print(f'共 {n_checks} 項檢查，通過 {n_checks - len(fails)}，失敗 {len(fails)}')
    sys.exit(1 if fails else 0)


# ───────────────────────── flow：改版前後比對送出的請求 ─────────────────────────
def flow_steps(env, ui):
    f = env.f
    new = ui == 'new'

    def save():
        f.click('#saveBtn')
        f.wait_for_function("()=>document.getElementById('actMsg')&&document.getElementById('actMsg').innerText.indexOf('已儲存')>=0", timeout=10000)
    # 1 改一格→儲存（紅單，第 1 列數量）
    open_slip(env, 'S20261207-0004')
    f.fill('#r0 [data-k="qty"]', '4')
    f.fill('#r0 [data-k="unit"]', '斤')
    f.fill('#r0 [data-k="unit_price"]', '237.5')
    save()
    # 2 手寫說明清空→儲存
    if new:
        f.click('#handEdit')
    f.fill('#f_hand', '')
    save()
    # 3 刪除列→儲存
    f.click('[data-del="11"]')
    save()
    # 4 入帳（可入帳那張，全部已打勾，確認視窗一律接受）
    open_slip(env, 'S20261206-0009')
    f.click('#confirmBtn')
    f.wait_for_function("()=>document.querySelector('#work .msg.ok')", timeout=10000)
    # 5 退回重拍（會跳 prompt，填原因）
    open_slip(env, 'S20261207-0015')
    f.click('#returnBtn')
    f.wait_for_function("()=>document.querySelector('#work .msg.ok')", timeout=10000)
    env.page.wait_for_timeout(500)


def cmd_flow(out, web=WEB, ui='new'):
    with sync_playwright() as pw:
        env = Env(pw, web=web, ui=ui)
        env.fake.log.clear()
        flow_steps(env, ui)
        log = [{'method': m, 'path': p, 'body': b} for m, p, b in env.fake.log]
        env.close()
    with open(out, 'w', encoding='utf-8') as fh:
        json.dump({'ui': ui, 'web': web, 'requests': log}, fh, ensure_ascii=False, indent=1)
    print(f'{len(log)} 個請求 → {out}')


# ───────────────────────── shots：截圖＋橫向捲動檢查 ─────────────────────────
def cmd_shots(outdir):
    os.makedirs(outdir, exist_ok=True)
    with sync_playwright() as pw:
        for vw, vh in ((1384, 1000), (390, 800), (320, 720)):
            env = Env(pw, vw=vw, vh=vh)
            f, page = env.f, env.page

            def scroll_items():
                f.evaluate("()=>{const d=document.querySelector('.dscroll'),w=document.querySelector('.itwrap');d.scrollTop+=w.getBoundingClientRect().top-d.getBoundingClientRect().top-2}")
                page.mouse.move(700, 5)
                page.wait_for_timeout(200)

            def shot(name):
                page.wait_for_timeout(300)
                page.screenshot(path=os.path.join(outdir, f'{name}-{vw}.png'))
            shot('01-待核對清單')
            no_hscroll(env, f'{vw} 清單')
            open_slip(env, 'S20261207-0004')
            shot('02-不能入帳')
            no_hscroll(env, f'{vw} 不能入帳')
            if vw >= 861:
                scroll_items()
                vis = f.evaluate("()=>{const t=document.querySelector('.dfoot').getBoundingClientRect().top,b=document.querySelector('.dscroll').getBoundingClientRect();return [...document.querySelectorAll('#tb .lcard[id^=r]')].filter(r=>{const x=r.getBoundingClientRect();return x.top>=b.top&&x.bottom<=t}).length}")
                check(f'1384x{vh} 不能入帳（捲到品項表）：品項表至少露出 4 列（實際 {vis} 列）', vis >= 4, vis)
                shot('02b-不能入帳-品項表')
                f.evaluate("()=>{document.querySelector('.dscroll').scrollTop=0}")
            if vw >= 861:
                scroll_items()
                f.hover('#r0 [data-k=qty]')
                shot('03-不能入帳-滑過原因')
                scroll_items()
                n0 = f.evaluate("()=>document.querySelectorAll('#tb .lcard[id^=r]').length")
                f.click('#onlyBad')
                page.wait_for_timeout(200)
                n1 = f.evaluate("()=>[...document.querySelectorAll('#tb .lcard[id^=r]')].filter(r=>r.offsetParent&&getComputedStyle(r).display!=='none').length")
                check(f'「只看有問題的」前後：{n0} 列 → {n1} 列（只剩有問題的）', 0 < n1 < n0, (n0, n1))
                scroll_items()
                f.click('#onlyBad')
            else:
                f.evaluate("()=>{document.querySelector('.work').scrollTo(0, 99999)}")
                shot('03-不能入帳-往下捲')
                no_hscroll(env, f'{vw} 不能入帳（往下捲）')
                f.click('#backList')
            if vw < 861:
                f.click('#backList') if f.evaluate("()=>!!document.getElementById('backList').offsetParent") else None
            open_slip(env, 'S20261206-0009')
            shot('05-可入帳')
            no_hscroll(env, f'{vw} 可入帳')
            if vw >= 861:
                scroll_items()
                vis = f.evaluate("()=>{const t=document.querySelector('.dfoot').getBoundingClientRect().top,b=document.querySelector('.dscroll').getBoundingClientRect();return [...document.querySelectorAll('#tb .lcard[id^=r]')].filter(r=>{const x=r.getBoundingClientRect();return x.top>=b.top&&x.bottom<=t}).length}")
                check(f'1384x{vh} 可入帳（捲到品項表）：品項表至少露出 4 列（實際 {vis} 列）', vis >= 4, vis)
                shot('05b-可入帳-品項表')
            if vw < 861:
                f.click('#backList')
            f.click('#esub button[data-sub=returned]')
            f.wait_for_function("()=>document.querySelectorAll('#list .item[data-id]').length===2")
            shot('06-退回清單')
            open_slip(env, 'S20261203-0005')
            shot('07-退回單張')
            no_hscroll(env, f'{vw} 退回單張')
            env.close()
        # 只換頂部的頁（價格提醒）：頂部同一排工具列、配色換藍，內容不動
        for vw, vh in ((1384, 860), (390, 800), (320, 720)):
            env = Env(pw, vw=vw, vh=vh, page_='reports.html', hash_='alerts')
            env.page.wait_for_timeout(400)
            env.page.screenshot(path=os.path.join(outdir, f'09-價格提醒只換頂部-{vw}.png'))
            no_hscroll(env, f'{vw} 價格提醒（只換頂部）')
            env.close()
        # 品項表一屏要看 6 列以上：視窗高 1272（同原型截圖高度）；1000 高時有紅旗的單每列約 100px 只露出 4～5 列
        for sid, nm in (('S20261207-0004', '02c-不能入帳-品項表6列'), ('S20261206-0009', '05c-可入帳-品項表6列')):
            env = Env(pw, vw=1384, vh=1272)
            open_slip(env, sid)
            env.f.evaluate("()=>{const d=document.querySelector('.dscroll'),w=document.querySelector('.itwrap');d.scrollTop+=w.getBoundingClientRect().top-d.getBoundingClientRect().top-2}")
            env.page.mouse.move(700, 5)
            env.page.wait_for_timeout(300)
            vis = env.f.evaluate("()=>{const t=document.querySelector('.dfoot').getBoundingClientRect().top,b=document.querySelector('.dscroll').getBoundingClientRect();return [...document.querySelectorAll('#tb .lcard[id^=r]')].filter(r=>{const x=r.getBoundingClientRect();return x.top>=b.top&&x.bottom<=t}).length}")
            check(f'1384x1272 {sid}：品項表至少露出 6 列（實際 {vis} 列）', vis >= 6, vis)
            no_hscroll(env, f'1384x1272 {sid}')
            env.page.screenshot(path=os.path.join(outdir, f'{nm}-1384.png'))
            if sid == 'S20261207-0004':      # 「只看有問題的」前後：沒問題的列（6、7、…）切換後消失
                n0 = env.f.evaluate("()=>[...document.querySelectorAll('#tb .lcard[id^=r]')].filter(r=>r.offsetParent).length")
                env.page.screenshot(path=os.path.join(outdir, '04a-只看有問題的-切換前-1384.png'))
                env.f.click('#onlyBad')
                env.page.mouse.move(700, 5)
                env.page.wait_for_timeout(300)
                n1 = env.f.evaluate("()=>[...document.querySelectorAll('#tb .lcard[id^=r]')].filter(r=>r.offsetParent).length")
                check(f'1384x1272 「只看有問題的」：{n0} 列 → {n1} 列，截圖前後各一張', 0 < n1 < n0, (n0, n1))
                env.page.screenshot(path=os.path.join(outdir, '04b-只看有問題的-切換後-1384.png'))
            env.close()
        # 管理系統殼的嵌入框最矮的情況（calc(100dvh-190px)、最低 520px）：視窗高 700 → 框高 520，三欄各自捲、底部動作列要看得到
        env = Env(pw, vw=1384, vh=700)
        env.f.click('#list .item[data-id="S20261207-0004"]')
        env.f.wait_for_function("()=>document.querySelector('#work h2')")
        env.page.wait_for_timeout(400)
        fr = env.page.evaluate("()=>document.getElementById('f').getBoundingClientRect().height")
        ft = env.f.evaluate("()=>({ih:innerHeight,doc:document.documentElement.scrollHeight,dscroll:document.querySelector('.dscroll').clientHeight,btns:[...document.querySelectorAll('#actions button')].map(b=>{const r=b.getBoundingClientRect();return r.bottom<=innerHeight&&r.top>=0})})")
        check(f'殼最矮的嵌入框（高 {fr:.0f}px）：頁面不捲、底部動作列三顆鈕都在框內、核對面板仍有 {ft["dscroll"]}px 可捲', fr <= 523 and ft['doc'] <= ft['ih'] and all(ft['btns']) and ft['dscroll'] >= 150, ft)
        env.page.screenshot(path=os.path.join(outdir, '08-殼最矮高度520-1384.png'))
        env.close()
    print(f'共 {n_checks} 項檢查，通過 {n_checks - len(fails)}，失敗 {len(fails)}')
    sys.exit(1 if fails else 0)


def cmd_diff(fa, fb):
    """比對兩份 flow 紀錄：方法、路徑（含查詢）、body 逐欄位都要相同。"""
    A = json.load(open(fa, encoding='utf-8'))['requests']
    B = json.load(open(fb, encoding='utf-8'))['requests']
    same = True
    for i in range(max(len(A), len(B))):
        a = A[i] if i < len(A) else None
        b = B[i] if i < len(B) else None
        ok = a == b
        same = same and ok
        t = a or b
        print(('  = ' if ok else '  ≠ ') + f"{i + 1:>2}. {t['method']:<4} {t['path']}" + ('' if ok else f"\n       舊：{a}\n       新：{b}"))
    print(f"舊版 {len(A)} 個請求、新版 {len(B)} 個請求；" + ('逐項相同（方法、路徑、body）' if same else '有差異'))
    sys.exit(0 if same else 1)


def main():
    a = sys.argv[1:]
    if not a:
        print(__doc__)
        sys.exit(2)
    opt = {}
    pos = []
    i = 0
    while i < len(a):
        if a[i] in ('--web', '--ui'):
            opt[a[i][2:]] = a[i + 1]
            i += 2
        else:
            pos.append(a[i])
            i += 1
    if pos[0] == 'check':
        cmd_check()
    elif pos[0] == 'shots':
        cmd_shots(pos[1])
    elif pos[0] == 'diff':
        cmd_diff(pos[1], pos[2])
    elif pos[0] == 'flow':
        cmd_flow(pos[1], opt.get('web', WEB), opt.get('ui', 'new'))


if __name__ == '__main__':
    main()
