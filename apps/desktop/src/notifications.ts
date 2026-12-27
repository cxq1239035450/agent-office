import { app, nativeImage, Notification, type BrowserWindow } from 'electron';
import { ALERT_LABELS, isOfficeAlert } from '@agent-office/shared';

const glyphs = [
  '75557',
  '26227',
  '71747',
  '71717',
  '55711',
  '74717',
  '74757',
  '71111',
  '75757',
  '75717',
  '02720',
];

/** Native Windows overlay icons are 16px BGRA bitmaps. Render 9+ above nine, leaving the exact count in the tooltip. */
export function attentionIcon(count: number) {
  const bytes = Buffer.alloc(16 * 16 * 4);
  const digits = count > 9 ? [9, 10] : [count];
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const i = (16 * y + x) * 4;
      if ((x - 7.5) ** 2 + (y - 7.5) ** 2 > 62) continue;
      const row = Math.floor((y - 3) / 2);
      const width = digits.length === 1 ? 2 : 1.5;
      const ink = digits.some((digit, index) => {
        const col = Math.floor(
          (x - (digits.length === 1 ? 5 : 2) - index * 7) / width,
        );
        return (
          row >= 0 &&
          row < 5 &&
          col >= 0 &&
          col < 3 &&
          Number(glyphs[digit][row]) & (4 >> col)
        );
      });
      bytes[i] = ink ? 255 : 55;
      bytes[i + 1] = ink ? 255 : 58;
      bytes[i + 2] = ink ? 255 : 215;
      bytes[i + 3] = 255;
    }
  return nativeImage.createFromBitmap(bytes, { width: 16, height: 16 });
}

/** Native UI is best-effort: a disabled notification daemon must not affect approvals or dispatch. */
export class DesktopAlerts {
  private readonly live = new Set<Notification>();
  count = 0;
  constructor(
    private readonly current: () => BrowserWindow | null,
    private readonly restore: () => void,
  ) {}

  update(value: unknown) {
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > 999999
    )
      return;
    this.count = value;
    const win = this.current();
    if (!win || win.isDestroyed()) return;
    try {
      if (process.platform === 'win32')
        win.setOverlayIcon(
          value ? attentionIcon(value) : null,
          value ? value + ' 项待处理' : '',
        );
      else app.setBadgeCount(value);
      if (!value) win.flashFrame(false);
    } catch {
      /* The taskbar integration is optional on some window managers. */
    }
  }

  show(value: unknown, icon?: string) {
    const win = this.current();
    if (!isOfficeAlert(value) || !win || win.isDestroyed() || win.isFocused())
      return false;
    if (value.kind !== 'completed') win.flashFrame(true);
    if (!Notification.isSupported()) return false;
    try {
      const alert = new Notification({
        title: 'Agent Office',
        body: ALERT_LABELS[value.kind],
        icon,
      });
      if (this.live.size >= 12) {
        const oldest = this.live.values().next().value;
        if (oldest) {
          oldest.close();
          this.live.delete(oldest);
        }
      }
      this.live.add(alert);
      const release = () => this.live.delete(alert);
      alert.once('close', release);
      alert.once('failed', release);
      alert.once('click', () => {
        release();
        if (win.isDestroyed() || win !== this.current()) return;
        this.restore();
        win.webContents.send('desktop:alert-click', value);
      });
      alert.show();
      return true;
    } catch {
      return false;
    }
  }

  clear() {
    for (const message of this.live) message.close();
    this.live.clear();
    this.update(0);
  }
}
