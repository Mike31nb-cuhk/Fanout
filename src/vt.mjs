// A tiny terminal screen: replays cursor moves and erases from a TUI's output so its final text can be read.
// Enough for Ink-style TUIs (Cursor's CLI); not a full VT100.
export class Screen {
  constructor(cols = 120, rows = 40) {
    this.cols = cols;
    this.rows = rows;
    this.lines = Array.from({ length: rows }, () => []);
    this.r = 0;
    this.c = 0;
  }

  #scroll() {
    this.lines.shift();
    this.lines.push([]);
    this.r = this.rows - 1;
  }

  #put(ch) {
    if (this.c >= this.cols) {
      this.c = 0;
      if (++this.r >= this.rows) this.#scroll();
    }
    this.lines[this.r][this.c++] = ch;
  }

  write(data) {
    const s = String(data);
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\x1b') {
        const csi = /^\x1b\[([?>=]?)([\d;]*)([ -/]*)([@-~])/.exec(s.slice(i, i + 32));
        if (csi) {
          this.#csi(csi[1], csi[2], csi[4]);
          i += csi[0].length - 1;
          continue;
        }
        const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(s.slice(i, i + 512));
        if (osc) {
          i += osc[0].length - 1;
          continue;
        }
        i += 1; // two-byte escape (ESC 7, ESC 8, ESC =, …)
        continue;
      }
      if (ch === '\r') this.c = 0;
      else if (ch === '\n') {
        if (++this.r >= this.rows) this.#scroll();
      } else if (ch === '\b') this.c = Math.max(0, this.c - 1);
      else if (ch >= ' ') this.#put(ch);
    }
  }

  #csi(prefix, params, final) {
    const n = params.split(';').map((p) => (p === '' ? NaN : Number(p)));
    const a = Number.isNaN(n[0]) ? 1 : n[0];
    const line = this.lines[this.r];
    switch (final) {
      case 'A': this.r = Math.max(0, this.r - a); break;
      case 'B': this.r = Math.min(this.rows - 1, this.r + a); break;
      case 'C': this.c = Math.min(this.cols - 1, this.c + a); break;
      case 'D': this.c = Math.max(0, this.c - a); break;
      case 'E': this.r = Math.min(this.rows - 1, this.r + a); this.c = 0; break;
      case 'F': this.r = Math.max(0, this.r - a); this.c = 0; break;
      case 'G': this.c = Math.max(0, a - 1); break;
      case 'H':
      case 'f':
        this.r = Math.min(this.rows - 1, Math.max(0, (Number.isNaN(n[0]) ? 1 : n[0]) - 1));
        this.c = Math.max(0, (Number.isNaN(n[1]) ? 1 : n[1]) - 1);
        break;
      case 'K': {
        const mode = Number.isNaN(n[0]) ? 0 : n[0];
        if (mode === 0) line.length = Math.min(line.length, this.c);
        else if (mode === 1) for (let k = 0; k <= this.c; k++) line[k] = ' ';
        else line.length = 0;
        break;
      }
      case 'J': {
        const mode = Number.isNaN(n[0]) ? 0 : n[0];
        if (mode === 0) {
          line.length = Math.min(line.length, this.c);
          for (let k = this.r + 1; k < this.rows; k++) this.lines[k] = [];
        } else if (mode === 2 || mode === 3) {
          this.lines = Array.from({ length: this.rows }, () => []);
        }
        break;
      }
      default:
        break; // colors, modes, scroll regions: irrelevant for reading text
    }
    void prefix;
  }

  text() {
    return this.lines.map((l) => Array.from(l, (ch) => ch ?? ' ').join('').trimEnd()).join('\n');
  }
}
