/* Music-rep Streamlined Monochrome Piano Roll Canvas
 * Viewport-sized virtual scrolling (never hits browser max canvas width on long songs).
 */
(function (global) {
  'use strict';

  const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);

  class PianoRoll {
    constructor(canvas, container, callbacks) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.container = container;
      this.cb = callbacks || {};

      this.notes = [];
      this.duration = 0;
      this.pxPerSec = 90;
      this.keyWidth = 54;
      this.rulerHeight = 26;
      this.minMidi = 55;
      this.maxMidi = 76;

      this.playhead = 0;
      this.selectedPitch = null;
      this.selectedNoteId = null;
      this.scope = 'pitch';
      this.getRuleForNote = () => null;

      // Sticky viewport canvas + horizontal scroll spacer
      this.canvas.style.position = 'sticky';
      this.canvas.style.left = '0px';
      this.canvas.style.top = '0px';

      this.spacer = document.createElement('div');
      this.spacer.style.height = '1px';
      this.spacer.style.marginTop = '-1px';
      this.spacer.style.pointerEvents = 'none';
      this.container.appendChild(this.spacer);

      this._bindEvents();
    }

    setData(notes, duration) {
      this.notes = notes || [];
      this.duration = Math.max(duration || 0, 1);

      if (this.notes.length > 0) {
        let lo = 127;
        let hi = 0;
        for (const n of this.notes) {
          if (n.midi < lo) lo = n.midi;
          if (n.midi > hi) hi = n.midi;
        }
        this.minMidi = Math.max(24, lo - 2);
        this.maxMidi = Math.min(108, hi + 2);
        if (this.maxMidi - this.minMidi < 12) {
          const pad = Math.ceil((12 - (this.maxMidi - this.minMidi)) / 2);
          this.minMidi = Math.max(24, this.minMidi - pad);
          this.maxMidi = Math.min(108, this.maxMidi + pad);
        }
      }
      this.container.scrollLeft = 0;
      this.resizeAndDraw();
    }

    setZoom(pxPerSec) {
      const prevCenterSec = (this.container.scrollLeft + (this.viewW - this.keyWidth) * 0.5) / this.pxPerSec;
      this.pxPerSec = Math.max(24, Math.min(320, pxPerSec));
      this.resizeAndDraw();
      this.container.scrollLeft = Math.max(0, prevCenterSec * this.pxPerSec - (this.viewW - this.keyWidth) * 0.5);
      this.draw();
    }

    setSelection({ scope, selectedPitch, selectedNoteId }) {
      this.scope = scope;
      this.selectedPitch = selectedPitch;
      this.selectedNoteId = selectedNoteId;
      this.draw();
    }

    setPlayhead(sec, autoScroll = false) {
      this.playhead = sec;
      if (autoScroll) {
        const contentX = sec * this.pxPerSec;
        const left = this.container.scrollLeft;
        const timelineW = Math.max(100, (this.viewW || 800) - this.keyWidth);
        if (contentX > left + timelineW - 60 || contentX < left) {
          this.container.scrollLeft = Math.max(0, contentX - timelineW * 0.25);
        }
      }
      this.draw();
    }

    getPalette() {
      const dark = document.documentElement.getAttribute('data-theme') === 'dark';
      return dark
        ? {
            bg: '#0B0B0C',
            rowAlt: '#111113',
            line: '#232326',
            lineStrong: '#34343A',
            ink: '#FFFFFF',
            inv: '#0B0B0C',
            mute: '#8E8E95',
            keyBg: '#141416',
            blackKey: '#1F1F24',
            highlightRow: 'rgba(255,255,255,0.07)',
          }
        : {
            bg: '#FFFFFF',
            rowAlt: '#F9F9FB',
            line: '#E8E8EC',
            lineStrong: '#D2D2D8',
            ink: '#0B0B0C',
            inv: '#FFFFFF',
            mute: '#6E6E73',
            keyBg: '#FAFAFC',
            blackKey: '#EEEEF2',
            highlightRow: 'rgba(11,11,12,0.055)',
          };
    }

    resizeAndDraw() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewW = this.container.clientWidth || 800;
      const viewH = this.container.clientHeight || 310;
      const totalW = Math.max(viewW, Math.ceil(this.keyWidth + this.duration * this.pxPerSec + 60));

      this.viewW = viewW;
      this.viewH = viewH;
      this.totalW = totalW;

      this.spacer.style.width = `${totalW}px`;
      this.canvas.style.width = `${viewW}px`;
      this.canvas.style.height = `${viewH}px`;
      this.canvas.width = Math.floor(viewW * dpr);
      this.canvas.height = Math.floor(viewH * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.draw();
    }

    draw() {
      const ctx = this.ctx;
      const w = this.viewW || 800;
      const h = this.viewH || 310;
      const scrollX = this.container.scrollLeft || 0;
      const p = this.getPalette();

      ctx.fillStyle = p.bg;
      ctx.fillRect(0, 0, w, h);

      const rows = this.maxMidi - this.minMidi + 1;
      const gridH = h - this.rulerHeight;
      const rowH = gridH / rows;

      const visibleStartSec = Math.max(0, scrollX / this.pxPerSec);
      const visibleEndSec = (scrollX + w - this.keyWidth) / this.pxPerSec;

      // 1. Pitch rows
      for (let m = this.maxMidi; m >= this.minMidi; m--) {
        const rowIdx = this.maxMidi - m;
        const y = this.rulerHeight + rowIdx * rowH;
        const isBlack = BLACK_KEYS.has(m % 12);

        if (isBlack) {
          ctx.fillStyle = p.rowAlt;
          ctx.fillRect(this.keyWidth, y, w - this.keyWidth, rowH);
        }

        if ((this.scope === 'pitch' && this.selectedPitch === m) || this.scope === 'all') {
          ctx.fillStyle = p.highlightRow;
          ctx.fillRect(this.keyWidth, y, w - this.keyWidth, rowH);
        }

        ctx.strokeStyle = p.line;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(this.keyWidth, Math.round(y) + 0.5);
        ctx.lineTo(w, Math.round(y) + 0.5);
        ctx.stroke();
      }

      // 2. Time grid & Ruler (only visible range)
      ctx.fillStyle = p.keyBg;
      ctx.fillRect(0, 0, w, this.rulerHeight);
      ctx.strokeStyle = p.line;
      ctx.beginPath();
      ctx.moveTo(0, this.rulerHeight - 0.5);
      ctx.lineTo(w, this.rulerHeight - 0.5);
      ctx.stroke();

      const stepSec = this.pxPerSec < 40 ? 5 : this.pxPerSec < 75 ? 2 : 1;
      const firstTick = Math.floor(visibleStartSec / stepSec) * stepSec;
      ctx.font = '500 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textBaseline = 'middle';

      for (let s = firstTick; s <= Math.ceil(visibleEndSec) + stepSec; s += stepSec) {
        const x = Math.round(this.keyWidth + s * this.pxPerSec - scrollX) + 0.5;
        if (x < this.keyWidth) continue;
        if (x > w) break;

        ctx.strokeStyle = p.line;
        ctx.beginPath();
        ctx.moveTo(x, this.rulerHeight);
        ctx.lineTo(x, h);
        ctx.stroke();

        ctx.fillStyle = p.mute;
        const mins = Math.floor(s / 60);
        const secs = String(s % 60).padStart(2, '0');
        ctx.fillText(`${mins}:${secs}`, x + 4, this.rulerHeight / 2);
      }

      // 3. Monophonic Note Capsules (clipped to timeline area)
      ctx.save();
      ctx.beginPath();
      ctx.rect(this.keyWidth, this.rulerHeight, w - this.keyWidth, gridH);
      ctx.clip();

      for (const n of this.notes) {
        if (n.start + n.duration < visibleStartSec - 0.1) continue;
        if (n.start > visibleEndSec + 0.1) break;
        if (n.midi < this.minMidi || n.midi > this.maxMidi) continue;

        const rowIdx = this.maxMidi - n.midi;
        const y = this.rulerHeight + rowIdx * rowH + Math.max(1.5, rowH * 0.14);
        const nh = Math.max(5, rowH - Math.max(3, rowH * 0.28));
        const x = this.keyWidth + n.start * this.pxPerSec - scrollX;
        const nw = Math.max(6, n.duration * this.pxPerSec - 1.5);
        const r = Math.min(nh / 2, nw / 2, 7);

        const rule = this.getRuleForNote(n);
        const isReplaced = !!rule;
        const isSelected =
          this.scope === 'all' ||
          (this.scope === 'note' && this.selectedNoteId === n.id) ||
          (this.scope === 'pitch' && this.selectedPitch === n.midi);

        ctx.beginPath();
        ctx.roundRect(x, y, nw, nh, r);

        if (isReplaced) {
          ctx.fillStyle = p.bg;
          ctx.fill();
          ctx.lineWidth = isSelected ? 2.4 : 1.7;
          ctx.strokeStyle = p.ink;
          ctx.stroke();

          if (nw >= 10) {
            ctx.fillStyle = p.ink;
            ctx.beginPath();
            ctx.arc(x + Math.min(nw / 2, 6.5), y + nh / 2, Math.min(2.6, nh * 0.25), 0, Math.PI * 2);
            ctx.fill();
          }
          if (nw >= 26 && rule.shiftPitch) {
            ctx.strokeStyle = p.mute;
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.moveTo(x + 12, y + nh / 2);
            ctx.lineTo(x + nw - 5, y + nh / 2);
            ctx.stroke();
          }
        } else {
          ctx.fillStyle = isSelected ? p.ink : p.mute;
          ctx.globalAlpha = isSelected ? 0.96 : 0.45;
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      }
      ctx.restore();

      // 4. Sticky Left Piano Key Rail
      ctx.fillStyle = p.keyBg;
      ctx.fillRect(0, this.rulerHeight, this.keyWidth, gridH);

      for (let m = this.maxMidi; m >= this.minMidi; m--) {
        const rowIdx = this.maxMidi - m;
        const y = this.rulerHeight + rowIdx * rowH;
        const isBlack = BLACK_KEYS.has(m % 12);
        const isSel = this.scope === 'pitch' && this.selectedPitch === m;

        if (isSel) {
          ctx.fillStyle = p.ink;
          ctx.fillRect(0, y, this.keyWidth, rowH);
        } else if (isBlack) {
          ctx.fillStyle = p.blackKey;
          ctx.fillRect(0, y, this.keyWidth, rowH);
        }

        ctx.strokeStyle = p.line;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(this.keyWidth, Math.round(y) + 0.5);
        ctx.stroke();

        if (rowH >= 10 || m % 12 === 0 || isSel) {
          ctx.fillStyle = isSel ? p.inv : p.mute;
          ctx.font = `${isSel || m % 12 === 0 ? '700' : '500'} 10px ui-monospace, SFMono-Regular, Menlo, monospace`;
          ctx.textBaseline = 'middle';
          ctx.fillText(global.MusicEngine.midiToNoteName(m), 8, y + rowH / 2);
        }
      }

      ctx.strokeStyle = p.lineStrong;
      ctx.beginPath();
      ctx.moveTo(this.keyWidth - 0.5, 0);
      ctx.lineTo(this.keyWidth - 0.5, h);
      ctx.stroke();

      // 5. Playhead
      const px = this.keyWidth + this.playhead * this.pxPerSec - scrollX;
      if (px >= this.keyWidth && px <= w) {
        ctx.strokeStyle = p.ink;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, h);
        ctx.stroke();

        ctx.fillStyle = p.ink;
        ctx.beginPath();
        ctx.arc(px, this.rulerHeight / 2, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    _bindEvents() {
      this.container.addEventListener('scroll', () => this.draw(), { passive: true });

      this.canvas.addEventListener('click', (e) => {
        if (!this.notes.length) return;
        const rect = this.canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const scrollX = this.container.scrollLeft || 0;

        if (y <= this.rulerHeight && x >= this.keyWidth) {
          const t = Math.max(0, (x - this.keyWidth + scrollX) / this.pxPerSec);
          if (this.cb.onSeek) this.cb.onSeek(t);
          return;
        }

        const rows = this.maxMidi - this.minMidi + 1;
        const rowH = (this.viewH - this.rulerHeight) / rows;
        const rowIdx = Math.floor((y - this.rulerHeight) / rowH);
        const midi = this.maxMidi - rowIdx;

        if (x < this.keyWidth) {
          if (midi >= this.minMidi && midi <= this.maxMidi && this.cb.onSelectPitch) {
            this.cb.onSelectPitch(midi);
          }
          return;
        }

        const timeSec = (x - this.keyWidth + scrollX) / this.pxPerSec;
        const hit = this.notes.find(
          (n) => n.midi === midi && timeSec >= n.start - 0.03 && timeSec <= n.start + n.duration + 0.03
        );
        if (hit && this.cb.onSelectNote) {
          this.cb.onSelectNote(hit);
        } else if (this.cb.onSeek) {
          this.cb.onSeek(timeSec);
        }
      });

      window.addEventListener('resize', () => this.resizeAndDraw());
    }
  }

  global.PianoRoll = PianoRoll;
})(window);
