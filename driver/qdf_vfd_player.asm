; ============================================================================
; MZ-1500 Studio / VFD Meter Player UI (QDF Export 用モジュール)
; ============================================================================
; 前提:
;   - driver/mzsd_driver.asm と連結してアセンブルされる。
;   - エントリ (vfd_player_main) へは mzsd_driver.asm の初期化・タイマー設定完了後に
;     jump して入る (IM 1 / 割り込み有効)。
;   - MZ-1500 Text VRAM (0xD000-0xD3E7) + Attribute VRAM (0xD800-0xDBE7) を使用。
;   - キーボードスキャンは 8255 PPI (0xE000 strobe / 0xE001 active-low data) を使用。
;   - ワーク領域は 0xB800-0xB8FF (LSTACK_BASE 末尾 0xB798 〜 SP 0xBFFF の空き RAM)。
; ============================================================================

VFD_VRAM        equ     0xD000
VFD_ATTR        equ     0xD800
VFD_KEY_PORTA   equ     0xE000
VFD_KEY_PORTB   equ     0xE001

; ---- プレイヤーワーク変数 (0xB800-0xB8FF)
VFD_CUR_SONG    equ     0xB800          ; 現在の曲インデックス (0..N-1)
VFD_SCROLL_TOP  equ     0xB801          ; プレイリスト表示先頭インデックス
VFD_PAUSED      equ     0xB802          ; 0: 通常 / 1: 一時停止中
VFD_SUBSEC      equ     0xB803          ; 0..59 フレームカウンタ
VFD_SEC         equ     0xB804          ; 経過秒 (0..59)
VFD_MIN         equ     0xB805          ; 経過分 (0..99)
VFD_LAST_STAT   equ     0xB806          ; 直前の表示ステータス (0:STOP 1:PLAY 2:PAUSE)
VFD_DECAY_DIV   equ     0xB807          ; メーター減衰分周カウンタ
VFD_PREV_KEYS   equ     0xB810          ; 6B: 直前のキー状態 (strobe F3..F7, F0)
VFD_NEW_KEYS    equ     0xB818          ; 6B: 今フレームの押下エッジ (1 = 押された瞬間)
VFD_LEVELS      equ     0xB820          ; 17B: 各チャンネルの平滑化レベル (0..15)
VFD_LAST_BAR    equ     0xB840          ; 17B: 前回描画したレベル (0xFF = 未描画)
VFD_LAST_NOTE   equ     0xB851          ; 17B: 前回描画したノート番号 / 状態 (0xFF = 未描画)

VFD_SONG_STRIDE equ     48              ; 曲テーブル 1 エントリサイズ (48B)
VFD_PLAYLIST_H  equ     8               ; プレイリスト表示行数 (Rows 15..22)

; ---- Attribute 色コード (bit6-4: 前景色, bit2-0: 背景色)
ATTR_BLACK      equ     0x00
ATTR_BLUE       equ     0x10
ATTR_RED        equ     0x20
ATTR_MAGENTA    equ     0x30
ATTR_GREEN      equ     0x40
ATTR_CYAN       equ     0x50
ATTR_YELLOW     equ     0x60
ATTR_WHITE      equ     0x70
ATTR_SEL_ROW    equ     0x71            ; 白文字 + 青背景 (選択中プレイリスト行)

; ---- MZ-1500 ディスプレイコード定数 (FONT.ROM 確認済み)
DC_SPACE        equ     0x00
DC_ZERO         equ     0x20
DC_DASH         equ     0x2A
DC_DOT          equ     0x2E
DC_TOPLINE      equ     0x70            ; 上辺細線
DC_MIDLINE      equ     0x34            ; 中央横線
DC_VBAR         equ     0x35            ; 中央縦線
DC_TRI_R        equ     0x44            ; 右向き三角 (▶)
DC_FULL         equ     0x43            ; 全塗りブロック (8px)
DC_HALF         equ     0x7B            ; 左半分ブロック (4px)
DC_COLON        equ     0x4F            ; ':'

; ============================================================================
; メインエントリ (entry から呼ばれる)
; ============================================================================
vfd_player_main:
        di
        ; QDF 単体起動時はデフォルトで L ループを有効にし、最初は停止状態 (STOPPED) で待機する
        ld      a,(CB_STATUS)
        or      STAT_LOOP
        res     0,a                     ; STAT_PLAY = 0 (停止状態で起動)
        ld      (CB_STATUS),a
        call    all_keyoff
        call    init_sound

        call    vfd_clear_work
        call    vfd_init_keys
        call    vfd_draw_static
        call    vfd_draw_song_info
        call    vfd_draw_playlist
        call    vfd_draw_status
        call    vfd_draw_loop_flag
        call    vfd_draw_clock
        call    vfd_update_meters
        ei

vfd_main_loop:
        halt                            ; 60Hz ISR (process_frame) 完了を待つ
        call    vfd_scan_keys
        call    vfd_handle_keys
        call    vfd_tick_clock
        call    vfd_update_status_badge
        call    vfd_update_meters
        jr      vfd_main_loop

; ---- プレイヤーワーク初期化
vfd_clear_work:
        ld      hl,VFD_CUR_SONG
        ld      de,VFD_CUR_SONG+1
        ld      bc,0x003F
        ld      (hl),0
        ldir
        ld      a,0xFF
        ld      (VFD_LAST_STAT),a       ; 初回必ずステータス描画させる
        jp      vfd_invalidate_meters

; ---- 17ch メーター描画キャッシュを無効化 (全チャンネル再描画)
vfd_invalidate_meters:
        ld      hl,VFD_LAST_BAR
        ld      de,VFD_LAST_BAR+1
        ld      bc,33                   ; 17 + 17 - 1
        ld      (hl),0xFF
        ldir
        ret

; ============================================================================
; 画面全体 (静的レイアウト) の初期描画
; ============================================================================
vfd_draw_static:
        ; 全画面クリア (Space + 黒)
        ld      hl,VFD_VRAM
        ld      de,VFD_VRAM+1
        ld      bc,999
        ld      (hl),DC_SPACE
        ldir
        ld      hl,VFD_ATTR
        ld      de,VFD_ATTR+1
        ld      bc,999
        ld      (hl),ATTR_BLACK
        ldir

        ; Row 0: ヘッダタイトル
        ld      hl,VFD_VRAM
        ld      de,vfd_str_header
        ld      c,ATTR_CYAN
        call    vfd_print_ascii

        ; Row 1: 上罫線 (0x70)
        ld      hl,VFD_VRAM+40
        ld      a,DC_TOPLINE
        ld      c,ATTR_CYAN
        call    vfd_fill_row

        ; Row 2: TITLE: / BPM: ラベル
        ld      hl,VFD_VRAM+80
        ld      de,vfd_str_title_lbl
        ld      c,ATTR_CYAN
        call    vfd_print_ascii
        ld      hl,VFD_VRAM+80+33
        ld      de,vfd_str_bpm_lbl
        ld      c,ATTR_CYAN
        call    vfd_print_ascii

        ; Row 3: BY   : ラベル
        ld      hl,VFD_VRAM+120
        ld      de,vfd_str_by_lbl
        ld      c,ATTR_CYAN
        call    vfd_print_ascii

        ; Row 4 / Row 14 / Row 23: 区切り線
        ld      hl,VFD_VRAM+160
        ld      a,DC_MIDLINE
        ld      c,ATTR_BLUE
        call    vfd_fill_row
        ld      hl,VFD_VRAM+560
        ld      a,DC_MIDLINE
        ld      c,ATTR_BLUE
        call    vfd_fill_row
        ld      hl,VFD_VRAM+920
        ld      a,DC_MIDLINE
        ld      c,ATTR_BLUE
        call    vfd_fill_row

        ; Rows 5..13: 中央縦仕切り & チャンネルラベル初期描画
        ld      b,9
        ld      hl,VFD_VRAM+200+19
vfd_ds_vbar:
        ld      (hl),DC_VBAR
        push    hl
        ld      de,0x0800               ; VRAM -> ATTR オフセット (+0x0800)
        add     hl,de
        ld      (hl),ATTR_BLUE
        pop     hl
        ld      de,40
        add     hl,de
        djnz    vfd_ds_vbar

        ; 左列 9ch ラベル (P1, P2, P3, N1, P4, P5, P6, N2, BP)
        ld      b,9
        ld      ix,vfd_left_labels
        ld      hl,VFD_VRAM+200
vfd_ds_lbl_l:
        ld      a,(ix+0)
        call    vfd_ascii_char_to_dc
        ld      (hl),a
        inc     hl
        ld      a,(ix+1)
        call    vfd_ascii_char_to_dc
        ld      (hl),a
        dec     hl
        ld      c,(ix+2)                ; 属性色
        call    vfd_set_attr_pair
        inc     ix
        inc     ix
        inc     ix
        ld      de,40
        add     hl,de
        djnz    vfd_ds_lbl_l

        ; 右列 8ch ラベル (F1..F8)
        ld      b,8
        ld      ix,vfd_right_labels
        ld      hl,VFD_VRAM+200+21
vfd_ds_lbl_r:
        ld      a,(ix+0)
        call    vfd_ascii_char_to_dc
        ld      (hl),a
        inc     hl
        ld      a,(ix+1)
        call    vfd_ascii_char_to_dc
        ld      (hl),a
        dec     hl
        ld      c,(ix+2)
        call    vfd_set_attr_pair
        inc     ix
        inc     ix
        inc     ix
        ld      de,40
        add     hl,de
        djnz    vfd_ds_lbl_r

        ; Row 13 右側: 音源バッジ文字列
        ld      hl,VFD_VRAM+520+21
        ld      de,vfd_str_hw_badge
        ld      c,ATTR_CYAN
        call    vfd_print_ascii

        ; Row 24: 操作ガイド
        ld      hl,VFD_VRAM+960
        ld      de,vfd_str_guide
        ld      c,ATTR_CYAN
        call    vfd_print_ascii
        ret

; ---- (hl) と (hl+1) の属性を c に設定 (VRAM アドレス hl を保存)
vfd_set_attr_pair:
        push    hl
        push    de
        ld      de,0x0800
        add     hl,de
        ld      (hl),c
        inc     hl
        ld      (hl),c
        pop     de
        pop     hl
        ret

; ---- 1 行 40 文字を 文字=a, 属性=c で埋める
vfd_fill_row:
        push    bc
        push    de
        push    hl
        ld      b,40
vfd_fr_loop:
        ld      (hl),a
        push    hl
        ld      de,0x0800
        add     hl,de
        ld      (hl),c
        pop     hl
        inc     hl
        djnz    vfd_fr_loop
        pop     hl
        pop     de
        pop     bc
        ret

; ============================================================================
; 曲メタデータ描画 (Row 2, Row 3, Row 13 TRK)
; ============================================================================
; ---- a = 曲インデックス -> ix = vfd_song_table + a * 48
vfd_get_song_entry:
        ld      l,a
        ld      h,0
        add     hl,hl                   ; *2
        add     hl,hl                   ; *4
        add     hl,hl                   ; *8
        add     hl,hl                   ; *16
        ld      d,h
        ld      e,l
        add     hl,hl                   ; *32
        add     hl,de                   ; *48
        ld      de,vfd_song_table
        add     hl,de
        push    hl
        pop     ix
        ret

vfd_draw_song_info:
        ld      a,(VFD_CUR_SONG)
        call    vfd_get_song_entry      ; ix = song entry

        ; TITLE (24 chars at Row 2 col 7)
        push    ix
        pop     de
        inc     de
        inc     de
        inc     de
        inc     de                      ; de = entry + 4 (title[24])
        ld      hl,VFD_VRAM+80+7
        ld      b,24
        ld      c,ATTR_WHITE
        call    vfd_copy_dc

        ; COMPOSER (16 chars at Row 3 col 7)
        push    ix
        pop     de
        ld      hl,28
        add     hl,de
        ex      de,hl                   ; de = entry + 28 (composer[16])
        ld      hl,VFD_VRAM+120+7
        ld      b,16
        ld      c,ATTR_WHITE
        call    vfd_copy_dc

        ; BPM 3桁 (at Row 2 col 37)
        ld      e,(ix+2)
        ld      d,(ix+3)
        ex      de,hl                   ; hl = song BPM
        ld      de,VFD_VRAM+80+37
        ld      c,ATTR_YELLOW
        call    vfd_print_dec3

        ; Row 13 TRK:XX/YY (col 21..29)
        ld      hl,VFD_VRAM+520+21
        ld      de,vfd_str_trk_lbl
        ld      c,ATTR_CYAN
        call    vfd_print_ascii
        ld      a,(VFD_CUR_SONG)
        inc     a
        ld      hl,VFD_VRAM+520+25
        ld      c,ATTR_YELLOW
        call    vfd_print_dec2
        ld      hl,VFD_VRAM+520+27
        ld      (hl),0x2D               ; '/'
        push    hl
        ld      de,0x0800
        add     hl,de
        ld      (hl),ATTR_CYAN
        pop     hl
        ld      a,(vfd_song_count)
        ld      hl,VFD_VRAM+520+28
        ld      c,ATTR_CYAN
        call    vfd_print_dec2
        ret

; ============================================================================
; プレイリスト描画 (Rows 15..22, 最大 8 行)
; ============================================================================
vfd_draw_playlist:
        ; スクロール窓調整: CUR_SONG が [SCROLL_TOP .. SCROLL_TOP+7] に入るように
        ld      a,(VFD_CUR_SONG)
        ld      b,a
        ld      a,(VFD_SCROLL_TOP)
        cp      b
        jr      c,vfd_dp_chk_bot
        jr      z,vfd_dp_chk_bot
        ld      a,b
        ld      (VFD_SCROLL_TOP),a
        jr      vfd_dp_render
vfd_dp_chk_bot:
        add     a,VFD_PLAYLIST_H
        dec     a                       ; bottom = SCROLL_TOP + 7
        cp      b
        jr      nc,vfd_dp_render
        ld      a,b
        sub     VFD_PLAYLIST_H-1
        ld      (VFD_SCROLL_TOP),a

vfd_dp_render:
        ld      b,0                     ; row index 0..7
vfd_dp_row:
        push    bc
        ; hl = VFD_VRAM + (15 + b) * 40
        ld      a,15
        add     a,b
        ld      l,a
        ld      h,0
        add     hl,hl                   ; *2
        add     hl,hl                   ; *4
        add     hl,hl                   ; *8
        ld      d,h
        ld      e,l
        add     hl,hl                   ; *16
        add     hl,hl                   ; *32
        add     hl,de                   ; *40
        ld      de,VFD_VRAM
        add     hl,de                   ; hl = 行先頭 VRAM

        ld      a,(VFD_SCROLL_TOP)
        add     a,b                     ; a = songIdx
        ld      c,a                     ; c = songIdx
        ld      a,(vfd_song_count)
        cp      c
        jr      c,vfd_dp_empty
        jr      z,vfd_dp_empty          ; songIdx >= song_count -> 空行

        ; 行の属性色を決定 (選択中なら ATTR_SEL_ROW、それ以外は ATTR_CYAN)
        ld      a,(VFD_CUR_SONG)
        cp      c
        ld      e,ATTR_CYAN
        jr      nz,vfd_dp_not_sel
        ld      e,ATTR_SEL_ROW
vfd_dp_not_sel:
        push    de                      ; [1] e = row attr
        push    bc                      ; [2] c = songIdx
        ld      a,DC_SPACE
        ld      c,e
        call    vfd_fill_row            ; まず行全体をクリアして背景色を塗る
        pop     bc                      ; [2] c = songIdx
        pop     de                      ; [1] e = row attr

        ; col 1: 選択中なら ▶ (0x44)
        ld      a,(VFD_CUR_SONG)
        cp      c
        jr      nz,vfd_dp_no_tri
        inc     hl
        ld      (hl),DC_TRI_R
        push    hl
        push    de
        ld      de,0x0800
        add     hl,de
        ld      (hl),0x61               ; Yellow on Blue (選択矢印強調)
        pop     de
        pop     hl
        dec     hl
vfd_dp_no_tri:
        ; col 3..4: 2桁番号 (songIdx + 1)
        push    hl
        push    de
        push    bc
        inc     hl
        inc     hl
        inc     hl                      ; col 3
        ld      a,c
        inc     a                       ; 1-based
        ld      c,e
        call    vfd_print_dec2
        pop     bc
        pop     de
        pop     hl

        ; col 5: '.'
        push    hl
        push    de
        ld      de,5
        add     hl,de
        ld      (hl),DC_DOT
        pop     de
        pop     hl

        ; col 7..30: タイトル 24 文字
        push    bc
        push    de
        push    hl
        ld      a,c
        call    vfd_get_song_entry      ; ix = song entry (hl, de を変更する)
        pop     hl
        pop     de
        push    ix
        pop     bc
        inc     bc
        inc     bc
        inc     bc
        inc     bc                      ; bc = title[24]
        push    hl
        push    de
        ld      de,7
        add     hl,de                   ; hl = col 7
        ld      d,b
        ld      e,c                     ; de = title[24]
        pop     bc                      ; c = row attr (from pushed de)
        ld      b,24
        call    vfd_copy_dc
        pop     hl
        pop     bc
        jr      vfd_dp_next

vfd_dp_empty:
        ld      a,DC_SPACE
        ld      c,ATTR_BLACK
        call    vfd_fill_row

vfd_dp_next:
        pop     bc
        inc     b
        ld      a,b
        cp      VFD_PLAYLIST_H
        jp      c,vfd_dp_row
        ret

; ============================================================================
; ステータス / ループ / 時計 表示更新
; ============================================================================
vfd_update_status_badge:
        call    vfd_calc_status         ; a = 0:STOP, 1:PLAY, 2:PAUSE
        ld      hl,VFD_LAST_STAT
        cp      (hl)
        ret     z
vfd_draw_status:
        call    vfd_calc_status
        ld      (VFD_LAST_STAT),a
        ld      hl,VFD_VRAM+31
        or      a
        jr      z,vfd_ds_stop
        cp      1
        jr      z,vfd_ds_play
        ld      de,vfd_str_paused
        ld      c,ATTR_YELLOW
        jp      vfd_print_ascii
vfd_ds_play:
        ld      de,vfd_str_playing
        ld      c,ATTR_GREEN
        jp      vfd_print_ascii
vfd_ds_stop:
        ld      de,vfd_str_stopped
        ld      c,ATTR_RED
        jp      vfd_print_ascii

vfd_calc_status:
        ld      a,(VFD_PAUSED)
        or      a
        jr      z,vfd_cs_np
        ld      a,2
        ret
vfd_cs_np:
        ld      a,(CB_STATUS)
        and     STAT_PLAY
        ret     z
        ld      a,1
        ret

vfd_draw_loop_flag:
        ld      hl,VFD_VRAM+120+32
        ld      a,(CB_STATUS)
        and     STAT_LOOP
        jr      z,vfd_dl_off
        ld      de,vfd_str_loop_on
        ld      c,ATTR_GREEN
        jp      vfd_print_ascii
vfd_dl_off:
        ld      de,vfd_str_loop_off
        ld      c,ATTR_RED
        jp      vfd_print_ascii

vfd_tick_clock:
        ld      a,(VFD_PAUSED)
        or      a
        ret     nz
        ld      a,(CB_STATUS)
        and     STAT_PLAY
        ret     z
        ld      a,(VFD_SUBSEC)
        inc     a
        cp      60
        jr      c,vfd_tc_save_sub
        xor     a
        ld      (VFD_SUBSEC),a
        ld      a,(VFD_SEC)
        inc     a
        cp      60
        jr      c,vfd_tc_save_sec
        xor     a
        ld      (VFD_SEC),a
        ld      a,(VFD_MIN)
        inc     a
        cp      100
        jr      c,vfd_tc_save_min
        ld      a,99
vfd_tc_save_min:
        ld      (VFD_MIN),a
        jr      vfd_draw_clock
vfd_tc_save_sec:
        ld      (VFD_SEC),a
        jr      vfd_draw_clock
vfd_tc_save_sub:
        ld      (VFD_SUBSEC),a
        ret

vfd_draw_clock:
        ld      hl,VFD_VRAM+120+25
        ld      a,(VFD_MIN)
        ld      c,ATTR_CYAN
        call    vfd_print_dec2
        ld      hl,VFD_VRAM+120+27
        ld      (hl),DC_COLON
        push    hl
        ld      de,0x0800
        add     hl,de
        ld      (hl),ATTR_CYAN
        pop     hl
        ld      hl,VFD_VRAM+120+28
        ld      a,(VFD_SEC)
        ld      c,ATTR_CYAN
        call    vfd_print_dec2
        ret

; ============================================================================
; 17ch VFD リアルタイムレベルメーター & ノート更新
; ============================================================================
vfd_update_meters:
        ; 減衰分周カウンタ更新 (2フレームに1回レベル-1して滑らかに減衰)
        ld      a,(VFD_DECAY_DIV)
        xor     1
        ld      (VFD_DECAY_DIV),a

        ld      ix,CH_BLOCKS
        ld      iy,VFD_LEVELS
        ld      b,0                     ; ch = 0..16
vfd_um_ch:
        push    bc
        ; ターゲットレベル (0..15) を算出
        ld      a,(CB_STATUS)
        and     STAT_PLAY
        jr      z,vfd_um_zero
        bit     0,(ix+CH_FLAGS)         ; ended?
        jr      nz,vfd_um_zero
        ld      a,(ix+CH_GATE)
        or      (ix+CH_GATE+1)
        or      (ix+CH_VREL)
        jr      z,vfd_um_zero           ; 休符 / キーオフ済み
        ld      a,(ix+CH_ATT)
        cp      15
        jr      nc,vfd_um_zero
        ; 発音中: FM @v モードか判定
        bit     3,(ix+CH_FLAGS)
        jr      z,vfd_um_att
        ld      a,(ix+CH_FMODE)
        or      a
        jr      z,vfd_um_att
        ld      a,(ix+CH_FVOL)
        srl     a
        srl     a
        srl     a                       ; @v >> 3 = 0..15
        jr      vfd_um_have_tgt
vfd_um_att:
        ld      a,15
        sub     (ix+CH_ATT)             ; 15 - att = 1..15
        jr      vfd_um_have_tgt
vfd_um_zero:
        xor     a
vfd_um_have_tgt:
        ; 平滑化: target >= cur なら即追従、target < cur なら減衰
        ld      c,a                     ; c = target
        ld      a,(iy+0)                ; a = cur
        cp      c
        jr      c,vfd_um_jump
        jr      z,vfd_um_smooth_ok
        ld      a,(VFD_DECAY_DIV)
        or      a
        ld      a,(iy+0)
        jr      z,vfd_um_smooth_ok      ; 偶数フレームはホールド
        dec     a
        jr      vfd_um_store_lvl
vfd_um_jump:
        ld      a,c
vfd_um_store_lvl:
        ld      (iy+0),a
vfd_um_smooth_ok:
        ; ダーティ判定: 前回描画レベル・ノートと同一なら VRAM 書き換えをスキップ (高速化)
        ; a = 表示レベル (0..15), b = ch (0..16)
        push    af                      ; [1] level
        ld      e,b
        ld      d,0
        ld      hl,VFD_LAST_BAR
        add     hl,de
        cp      (hl)
        jr      nz,vfd_um_redraw
        ; レベル == 0 かつ前回も 0 ならノートも '---' のままなので即スキップ
        or      a
        jr      z,vfd_um_skip
        ; ノート値も一致しているか確認 (ノイズは CH_NOISE, トーンは CH_NOTE)
        bit     1,(ix+CH_FLAGS)
        jr      z,vfd_um_chk_tnote
        ld      a,(ix+CH_NOISE)
        jr      vfd_um_chk_ncmp
vfd_um_chk_tnote:
        ld      a,(ix+CH_NOTE)
vfd_um_chk_ncmp:
        ld      hl,VFD_LAST_NOTE
        add     hl,de
        cp      (hl)
        jr      z,vfd_um_skip
vfd_um_redraw:
        pop     af                      ; [1] level
        push    af                      ; [1] level
        ld      e,b
        ld      d,0
        ld      hl,VFD_LAST_BAR
        add     hl,de
        ld      (hl),a
        bit     1,(ix+CH_FLAGS)
        jr      z,vfd_um_sv_tnote
        ld      a,(ix+CH_NOISE)
        jr      vfd_um_sv_ncmp
vfd_um_sv_tnote:
        ld      a,(ix+CH_NOTE)
vfd_um_sv_ncmp:
        ld      hl,VFD_LAST_NOTE
        add     hl,de
        ld      (hl),a

        pop     af                      ; [1] level
        push    af                      ; [1] level
        call    vfd_ch_vram_addr        ; hl = チャンネルのノート開始 VRAM (col 3 or col 24)
        pop     af                      ; [1] level
        push    af                      ; [1] level
        push    hl                      ; [2] hl = note VRAM
        call    vfd_draw_ch_note
        pop     hl                      ; [2]
        inc     hl
        inc     hl
        inc     hl
        inc     hl                      ; hl = バー開始 VRAM (note+4 = col 7 or col 28)
        pop     af                      ; [1] level
        call    vfd_draw_bar
        jr      vfd_um_next
vfd_um_skip:
        pop     af                      ; [1] level を破棄
vfd_um_next:
        ld      de,CH_TOTAL
        add     ix,de
        inc     iy
        pop     bc
        inc     b
        ld      a,b
        cp      TRACK_COUNT
        jp      c,vfd_um_ch
        ret

; ---- b = ch (0..16) -> hl = note 描画先 VRAM アドレス
vfd_ch_vram_addr:
        ld      a,b
        cp      9
        jr      c,vfd_cva_left
        sub     9                       ; row = ch - 9 (0..7)
        ld      d,24
        jr      vfd_cva_calc
vfd_cva_left:
        ld      d,3
vfd_cva_calc:
        ; row = a + 5
        add     a,5
        ld      l,a
        ld      h,0
        add     hl,hl                   ; *2
        add     hl,hl                   ; *4
        add     hl,hl                   ; *8
        push    de
        ld      d,h
        ld      e,l
        add     hl,hl                   ; *16
        add     hl,hl                   ; *32
        add     hl,de                   ; *40
        pop     de
        ld      e,d
        ld      d,0
        add     hl,de
        ld      de,VFD_VRAM
        add     hl,de
        ret

; ---- 3文字のノート表示描画 (hl = VRAM先頭, a = 表示レベル, ix = CH_BLOCKS)
vfd_draw_ch_note:
        or      a
        jr      z,vfd_dcn_off
        bit     1,(ix+CH_FLAGS)         ; ノイズチャンネル?
        jr      z,vfd_dcn_tone
        ; ノイズ: WHT / PER
        ld      a,(ix+CH_NOISE)
        and     0x01
        ld      de,vfd_str_per
        jr      z,vfd_dcn_str
        ld      de,vfd_str_wht
vfd_dcn_str:
        ld      c,ATTR_YELLOW
        jp      vfd_print_ascii
vfd_dcn_off:
        ld      de,vfd_str_dash3
        ld      c,ATTR_BLUE
        jp      vfd_print_ascii

vfd_dcn_tone:
        ld      a,(ix+CH_NOTE)
        and     0x7F
        ld      b,0                     ; b = floor(note / 12)
vfd_dcn_div12:
        cp      12
        jr      c,vfd_dcn_mod
        sub     12
        inc     b
        jr      vfd_dcn_div12
vfd_dcn_mod:
        ; a = semitone (0..11), b = raw_oct
        push    bc
        add     a,a                     ; *2
        ld      e,a
        ld      d,0
        ; semitone テーブルから 2文字取得 (hl を破壊しないよう bc 使用)
        push    hl
        ld      hl,vfd_note_names
        add     hl,de
        ld      b,(hl)
        inc     hl
        ld      c,(hl)
        pop     hl
        ld      (hl),b
        inc     hl
        ld      (hl),c
        inc     hl
        pop     bc                      ; b = raw_oct
        ld      a,b
        or      a
        jr      z,vfd_dcn_suboct
        dec     a
        cp      10
        jr      c,vfd_dcn_octok
        ld      a,9
vfd_dcn_octok:
        add     a,DC_ZERO
        jr      vfd_dcn_wroct
vfd_dcn_suboct:
        ld      a,DC_DASH
vfd_dcn_wroct:
        ld      (hl),a
        dec     hl
        dec     hl                      ; hl を先頭に戻す
        ; 3文字分の属性を白に設定
        push    de
        ld      de,0x0800
        add     hl,de
        ld      (hl),ATTR_WHITE
        inc     hl
        ld      (hl),ATTR_WHITE
        inc     hl
        ld      (hl),ATTR_WHITE
        pop     de
        ret

; ---- 11文字 VFD バー描画 (hl = VRAM先頭, a = level 0..15)
;      level 0..15 を 0..22 半ブロックへ変換: half = level + (level >> 1) (最大 15+7=22)
vfd_draw_bar:
        ld      b,a
        srl     a
        add     a,b                     ; a = 0..22 (半ブロック単位)
        ld      d,a                     ; d = 残り半ブロック数
        ld      b,0                     ; b = セル位置 0..10
vfd_db_loop:
        ld      a,d
        cp      2
        jr      c,vfd_db_lt2
        ; >= 2: フルブロック (0x43)
        sub     2
        ld      d,a
        ld      (hl),DC_FULL
        call    vfd_bar_color           ; b (0..10) に応じた Green/Yellow/Red を設定
        jr      vfd_db_next
vfd_db_lt2:
        or      a
        jr      z,vfd_db_zero
        ; == 1: ハーフブロック (0x7B)
        ld      d,0
        ld      (hl),DC_HALF
        call    vfd_bar_color
        jr      vfd_db_next
vfd_db_zero:
        ; == 0: 消灯ドット ('.' / Blue)
        ld      (hl),DC_DOT
        push    hl
        push    de
        ld      de,0x0800
        add     hl,de
        ld      (hl),ATTR_BLUE
        pop     de
        pop     hl
vfd_db_next:
        inc     hl
        inc     b
        ld      a,b
        cp      11
        jr      c,vfd_db_loop
        ret

; ---- b = bar index (0..10), hl = VRAM cell -> Attr 設定
vfd_bar_color:
        push    hl
        push    de
        ld      a,b
        cp      7
        ld      c,ATTR_GREEN
        jr      c,vfd_bc_wr
        cp      9
        ld      c,ATTR_YELLOW
        jr      c,vfd_bc_wr
        ld      c,ATTR_RED
vfd_bc_wr:
        ld      de,0x0800
        add     hl,de
        ld      (hl),c
        pop     de
        pop     hl
        ret

; ============================================================================
; キーボード入力 (8255 PPI 0xE000 / 0xE001) & 操作ハンドラ
; ============================================================================
vfd_init_keys:
        ld      b,6
        ld      de,vfd_strobe_tbl
        ld      hl,VFD_PREV_KEYS
vfd_ik_loop:
        ld      a,(de)
        ld      (VFD_KEY_PORTA),a
        ld      a,(VFD_KEY_PORTB)
        ld      (hl),a
        inc     hl
        inc     de
        djnz    vfd_ik_loop
        ret

vfd_scan_keys:
        ld      b,6
        ld      c,0                     ; table index 0..5
vfd_sk_loop:
        push    bc
        ld      b,0
        ld      hl,vfd_strobe_tbl
        add     hl,bc
        ld      a,(hl)
        ld      (VFD_KEY_PORTA),a
        ld      a,(VFD_KEY_PORTB)       ; active-low: 0 = 押下
        ld      e,a                     ; e = cur
        cpl                             ; ~cur (1 = 押下)
        ld      d,a
        ld      hl,VFD_PREV_KEYS
        add     hl,bc
        ld      a,(hl)                  ; prev
        xor     e                       ; prev ^ cur (変化ビット)
        and     d                       ; 押された瞬間のみ 1
        ld      (hl),e                  ; prev = cur
        ld      hl,VFD_NEW_KEYS
        add     hl,bc
        ld      (hl),a                  ; VFD_NEW_KEYS[i] = edge
        pop     bc
        inc     c
        djnz    vfd_sk_loop
        ret

vfd_strobe_tbl:
        db      0xF3, 0xF4, 0xF5, 0xF6, 0xF7, 0xF0

vfd_handle_keys:
        ; [CR] (strobe F0 -> NEW_KEYS+5 bit 0): 選択曲の先頭から再生開始
        ld      a,(VFD_NEW_KEYS+5)
        bit     0,a
        call    nz,vfd_play_selected

        ; [SPACE] (strobe F6 -> NEW_KEYS+3 bit 4): 再生/一時停止/再開
        ld      a,(VFD_NEW_KEYS+3)
        bit     4,a
        call    nz,vfd_toggle_pause

        ; [L] (strobe F3 -> NEW_KEYS+0 bit 4): Loop toggle
        ld      a,(VFD_NEW_KEYS+0)
        bit     4,a
        call    nz,vfd_toggle_loop

        ; [UP] (strobe F7 -> NEW_KEYS+4 bit 5): 前の曲
        ld      a,(VFD_NEW_KEYS+4)
        bit     5,a
        call    nz,vfd_prev_song

        ; [DOWN] (strobe F7 -> NEW_KEYS+4 bit 4): 次の曲
        ld      a,(VFD_NEW_KEYS+4)
        bit     4,a
        call    nz,vfd_next_song

        ; 数字キー 1..9 (即曲選択)
        ; Strobe F5 (NEW_KEYS+2): bit7='1', bit6='2', bit5='3', bit4='4', bit2='9'
        ld      a,(VFD_NEW_KEYS+2)
        bit     7,a
        jr      nz,vfd_sel_0
        bit     6,a
        jr      nz,vfd_sel_1
        bit     5,a
        jr      nz,vfd_sel_2
        bit     4,a
        jr      nz,vfd_sel_3
        bit     2,a
        jr      nz,vfd_sel_8
        ; Strobe F4 (NEW_KEYS+1): bit3='5', bit2='6', bit1='7', bit0='8'
        ld      a,(VFD_NEW_KEYS+1)
        bit     3,a
        jr      nz,vfd_sel_4
        bit     2,a
        jr      nz,vfd_sel_5
        bit     1,a
        jr      nz,vfd_sel_6
        bit     0,a
        jr      nz,vfd_sel_7
        ret
vfd_sel_0:
        xor     a
        jp      vfd_switch_song
vfd_sel_1:
        ld      a,1
        jp      vfd_switch_song
vfd_sel_2:
        ld      a,2
        jp      vfd_switch_song
vfd_sel_3:
        ld      a,3
        jp      vfd_switch_song
vfd_sel_4:
        ld      a,4
        jp      vfd_switch_song
vfd_sel_5:
        ld      a,5
        jp      vfd_switch_song
vfd_sel_6:
        ld      a,6
        jp      vfd_switch_song
vfd_sel_7:
        ld      a,7
        jp      vfd_switch_song
vfd_sel_8:
        ld      a,8
        jp      vfd_switch_song

vfd_toggle_pause:
        ld      a,(VFD_PAUSED)
        or      a
        jr      nz,vfd_tp_resume
        ; 停止中なら最初から再生再開
        ld      a,(CB_STATUS)
        and     STAT_PLAY
        jr      z,vfd_tp_restart
        di
        ld      a,1
        ld      (VFD_PAUSED),a
        ld      a,(CB_STATUS)
        res     0,a
        ld      (CB_STATUS),a
        call    all_keyoff
        xor     a
        ld      (VSTAT),a               ; BEEP ゲートも OFF
        ei
        jp      vfd_draw_status
vfd_tp_resume:
        di
        xor     a
        ld      (VFD_PAUSED),a
        ld      a,(CB_STATUS)
        set     0,a
        ld      (CB_STATUS),a
        ei
        jp      vfd_draw_status
vfd_tp_restart:
        ld      a,(VFD_CUR_SONG)
        jp      vfd_switch_song

vfd_toggle_loop:
        ld      a,(CB_STATUS)
        xor     STAT_LOOP
        ld      (CB_STATUS),a
        jp      vfd_draw_loop_flag

vfd_play_selected:
        ld      a,(VFD_CUR_SONG)
        jp      vfd_switch_song

vfd_prev_song:
        ld      a,(vfd_song_count)
        cp      2
        ret     c
        ld      b,a
        ld      a,(VFD_CUR_SONG)
        or      a
        jr      nz,vfd_ps_dec
        ld      a,b
vfd_ps_dec:
        dec     a
        jr      vfd_move_or_play

vfd_next_song:
        ld      a,(vfd_song_count)
        cp      2
        ret     c
        ld      b,a
        ld      a,(VFD_CUR_SONG)
        inc     a
        cp      b
        jr      c,vfd_move_or_play
        xor     a

; ---- 停止中なら選択カーソルのみ移動、再生/一時停止中なら即切替再生
vfd_move_or_play:
        push    af
        call    vfd_calc_status         ; 0:STOP, 1:PLAY, 2:PAUSE
        or      a
        jr      z,vfd_mop_stopped
        pop     af
        jp      vfd_switch_song
vfd_mop_stopped:
        pop     af
        ; 選択のみ変更して停止状態を維持
        ld      (VFD_CUR_SONG),a
        xor     a
        ld      (VFD_SUBSEC),a
        ld      (VFD_SEC),a
        ld      (VFD_MIN),a
        call    vfd_draw_song_info
        call    vfd_draw_playlist
        call    vfd_draw_clock
        ret

; ---- 曲切替: a = 新しい曲インデックス (範囲外は無視)
vfd_switch_song:
        ld      b,a
        ld      a,(vfd_song_count)
        cp      b
        ret     c
        ret     z
        ld      a,b
        ld      (VFD_CUR_SONG),a

        di
        xor     a
        ld      (VFD_PAUSED),a
        ld      (VFD_SUBSEC),a
        ld      (VFD_SEC),a
        ld      (VFD_MIN),a
        ; メーターレベルクリア
        ld      hl,VFD_LEVELS
        ld      de,VFD_LEVELS+1
        ld      bc,16
        ld      (hl),0
        ldir
        call    vfd_invalidate_meters

        ld      a,(VFD_CUR_SONG)
        call    vfd_get_song_entry
        ld      e,(ix+0)
        ld      d,(ix+1)
        ex      de,hl
        call    load_song
        ei

        call    vfd_draw_song_info
        call    vfd_draw_playlist
        call    vfd_draw_clock
        call    vfd_draw_status
        ret

; ============================================================================
; テキスト / 数値 描画ユーティリティ
; ============================================================================
; ---- de = ヌル終端 ASCII 文字列 -> hl = VRAM 先頭, c = 属性色
vfd_print_ascii:
        push    af
        push    bc
        push    de
        push    hl
vfd_pa_loop:
        ld      a,(de)
        or      a
        jr      z,vfd_pa_done
        call    vfd_ascii_char_to_dc
        ld      (hl),a
        push    hl
        push    de
        ld      de,0x0800
        add     hl,de
        ld      (hl),c
        pop     de
        pop     hl
        inc     hl
        inc     de
        jr      vfd_pa_loop
vfd_pa_done:
        pop     hl
        pop     de
        pop     bc
        pop     af
        ret

; ---- de = 表示コード列, b = 文字数 -> hl = VRAM 先頭, c = 属性色
vfd_copy_dc:
        push    af
        push    bc
        push    de
        push    hl
vfd_cd_loop:
        ld      a,(de)
        ld      (hl),a
        push    hl
        push    de
        ld      de,0x0800
        add     hl,de
        ld      (hl),c
        pop     de
        pop     hl
        inc     hl
        inc     de
        djnz    vfd_cd_loop
        pop     hl
        pop     de
        pop     bc
        pop     af
        ret

; ---- a = 0..99 を 2 桁 10 進数で hl (VRAM) へ描画, c = 属性色
vfd_print_dec2:
        push    af
        push    bc
        push    de
        push    hl
        ld      b,0
vfd_pd2_loop:
        cp      10
        jr      c,vfd_pd2_ones
        sub     10
        inc     b
        jr      vfd_pd2_loop
vfd_pd2_ones:
        ld      d,a                     ; d = 1の位, b = 10の位
        ld      a,b
        add     a,DC_ZERO
        ld      (hl),a
        inc     hl
        ld      a,d
        add     a,DC_ZERO
        ld      (hl),a
        dec     hl
        call    vfd_set_attr_pair
        pop     hl
        pop     de
        pop     bc
        pop     af
        ret

; ---- hl = 0..999 を 3 桁 10 進数で de (VRAM) へ描画, c = 属性色
vfd_print_dec3:
        push    af
        push    bc
        push    de
        push    hl
        push    de                      ; [1] VRAM
        ld      b,0
        ld      de,100
vfd_pd3_100:
        or      a
        sbc     hl,de
        jr      c,vfd_pd3_100d
        inc     b
        jr      vfd_pd3_100
vfd_pd3_100d:
        add     hl,de
        ld      a,b
        or      a
        jr      nz,vfd_pd3_h_nz
        ld      a,DC_SPACE
        jr      vfd_pd3_h_wr
vfd_pd3_h_nz:
        add     a,DC_ZERO
vfd_pd3_h_wr:
        pop     de                      ; [1] de = VRAM
        ex      de,hl                   ; hl = VRAM, de = 残り (0..99)
        ld      (hl),a
        push    hl
        push    de
        ld      de,0x0800
        add     hl,de
        ld      (hl),c
        pop     de
        pop     hl
        inc     hl                      ; VRAM + 1
        ld      a,e                     ; 0..99
        call    vfd_print_dec2
        pop     hl
        pop     de
        pop     bc
        pop     af
        ret

; ---- ASCII -> MZ-1500 Display Code (Set 0)
vfd_ascii_char_to_dc:
        cp      0x20                    ; ' '
        jr      nz,vfd_ac_1
        ld      a,DC_SPACE
        ret
vfd_ac_1:
        cp      0x30                    ; '0'
        jr      c,vfd_ac_sym
        cp      0x3A                    ; ':' ('9' + 1)
        jr      nc,vfd_ac_alpha
        sub     0x10                    ; '0'..'9' -> 0x20..0x29
        ret
vfd_ac_alpha:
        cp      0x41                    ; 'A'
        jr      c,vfd_ac_sym
        cp      0x5B                    ; '[' ('Z' + 1)
        jr      nc,vfd_ac_low
        sub     0x40                    ; 'A'..'Z' -> 0x01..0x1A
        ret
vfd_ac_low:
        cp      0x61                    ; 'a'
        jr      c,vfd_ac_sym
        cp      0x7B                    ; '{' ('z' + 1)
        jr      nc,vfd_ac_sym
        sub     0x60                    ; 'a'..'z' -> 0x01..0x1A
        ret
vfd_ac_sym:
        cp      0x3A                    ; ':'
        jr      nz,vfd_ac_s2
        ld      a,DC_COLON
        ret
vfd_ac_s2:
        cp      0x2D                    ; '-'
        jr      nz,vfd_ac_s3
        ld      a,DC_DASH
        ret
vfd_ac_s3:
        cp      0x2F                    ; '/'
        jr      nz,vfd_ac_s4
        ld      a,0x2D
        ret
vfd_ac_s4:
        cp      0x2E                    ; '.'
        jr      nz,vfd_ac_s5
        ld      a,DC_DOT
        ret
vfd_ac_s5:
        cp      0x2B                    ; '+'
        jr      nz,vfd_ac_s6
        ld      a,0x6A
        ret
vfd_ac_s6:
        cp      0x23                    ; '#'
        jr      nz,vfd_ac_s7
        ld      a,0x63
        ret
vfd_ac_s7:
        cp      0x28                    ; '('
        jr      nz,vfd_ac_s8
        ld      a,0x68
        ret
vfd_ac_s8:
        cp      0x29                    ; ')'
        jr      nz,vfd_ac_unk
        ld      a,0x69
        ret
vfd_ac_unk:
        ld      a,DC_SPACE
        ret

; ============================================================================
; 文字列・テーブル定数
; ============================================================================
vfd_str_header:
        db      "MZ-1500 SOUND IDE PLAYER", 0
vfd_str_playing:
        db      "(PLAYING)", 0
vfd_str_paused:
        db      "(PAUSED )", 0
vfd_str_stopped:
        db      "(STOPPED)", 0
vfd_str_title_lbl:
        db      "TITLE: ", 0
vfd_str_bpm_lbl:
        db      "BPM:", 0
vfd_str_by_lbl:
        db      "BY   : ", 0
vfd_str_loop_on:
        db      "LOOP:ON ", 0
vfd_str_loop_off:
        db      "LOOP:OFF", 0
vfd_str_trk_lbl:
        db      "TRK:", 0
vfd_str_hw_badge:
        db      "          OPM+DCSG", 0
vfd_str_guide:
        db      "UP/DN:SONG  SPC/CR:PLAY  1-9:JMP  L:LOOP", 0
vfd_str_dash3:
        db      "---", 0
vfd_str_wht:
        db      "WHT", 0
vfd_str_per:
        db      "PER", 0

; 音名テーブル (Display Code 2文字 x 12)
vfd_note_names:
        db      0x03, DC_DASH           ; C-
        db      0x03, 0x63              ; C#
        db      0x04, DC_DASH           ; D-
        db      0x04, 0x63              ; D#
        db      0x05, DC_DASH           ; E-
        db      0x06, DC_DASH           ; F-
        db      0x06, 0x63              ; F#
        db      0x07, DC_DASH           ; G-
        db      0x07, 0x63              ; G#
        db      0x01, DC_DASH           ; A-
        db      0x01, 0x63              ; A#
        db      0x02, DC_DASH           ; B-

; 左列チャンネルラベル (char1, char2, attr) x 9
vfd_left_labels:
        db      'P', '1', ATTR_CYAN
        db      'P', '2', ATTR_CYAN
        db      'P', '3', ATTR_CYAN
        db      'N', '1', ATTR_YELLOW
        db      'P', '4', ATTR_CYAN
        db      'P', '5', ATTR_CYAN
        db      'P', '6', ATTR_CYAN
        db      'N', '2', ATTR_YELLOW
        db      'B', 'P', ATTR_YELLOW

; 右列チャンネルラベル (char1, char2, attr) x 8
vfd_right_labels:
        db      'F', '1', ATTR_MAGENTA
        db      'F', '2', ATTR_MAGENTA
        db      'F', '3', ATTR_MAGENTA
        db      'F', '4', ATTR_MAGENTA
        db      'F', '5', ATTR_MAGENTA
        db      'F', '6', ATTR_MAGENTA
        db      'F', '7', ATTR_MAGENTA
        db      'F', '8', ATTR_MAGENTA
