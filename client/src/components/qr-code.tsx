import { useMemo } from "react";

import qrFactory from "@/lib/qrcode-generator";

/**
 * Render a QR code as inline SVG.
 *
 * `qrcode-generator` is vendored (MIT, see the file header) so QR generation
 * stays client-side and offline — a channel invite link is not sent to a
 * third-party image service.
 */
export function QrCodeSvg({
  value,
  size = 208,
  className,
}: {
  value: string;
  size?: number;
  className?: string;
}) {
  const matrix = useMemo(() => {
    // Version 0 = pick the smallest version that fits; level M is a good
    // balance for a link read from a screen.
    const qr = (qrFactory as any)(0, "M");
    qr.addData(value);
    qr.make();

    const count: number = qr.getModuleCount();
    const margin = 4; // quiet zone required by the spec
    let path = "";
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (qr.isDark(row, col)) {
          path += `M${col + margin} ${row + margin}h1v1h-1z`;
        }
      }
    }
    return { total: count + margin * 2, path };
  }, [value]);

  return (
    <svg
      role="img"
      aria-label="Channel QR code"
      width={size}
      height={size}
      viewBox={`0 0 ${matrix.total} ${matrix.total}`}
      className={className}
      data-testid="channel-qr-code"
    >
      <rect width={matrix.total} height={matrix.total} fill="#ffffff" />
      <path d={matrix.path} fill="#000000" shapeRendering="crispEdges" />
    </svg>
  );
}
