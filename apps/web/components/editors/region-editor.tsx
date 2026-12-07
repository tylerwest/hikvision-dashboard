'use client';

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Point } from '@/lib/write/editors';

const CANVAS_WIDTH = 960;
const CANVAS_HEIGHT = 540;
const HIT_RADIUS = 0.025;

export interface RegionEditorProps {
  imageUrl: string;
  mode: 'polygon' | 'line';
  points: Point[];
  onChange: (points: Point[]) => void;
  onEscape?: () => void;
  disabled?: boolean;
  maxPoints?: number;
  label: string;
  hint?: string;
}

/**
 * Canvas editor for geometry rules. Points are normalized to 0..1 so the same
 * draft works regardless of the device's coordinate scale (704×576, 0..1000,
 * or 0..10000). The parent converts to device units on save.
 */
export function RegionEditor({
  imageUrl,
  mode,
  points,
  onChange,
  onEscape,
  disabled = false,
  maxPoints = 10,
  label,
  hint,
}: RegionEditorProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [imageReady, setImageReady] = useState(false);

  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      imageRef.current = image;
      setImageReady(true);
    };
    image.onerror = () => {
      imageRef.current = null;
      setImageReady(false);
    };
    image.src = imageUrl;
    return () => {
      image.onload = null;
      image.onerror = null;
    };
  }, [imageUrl]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;

    const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
    canvas.width = CANVAS_WIDTH * dpr;
    canvas.height = CANVAS_HEIGHT * dpr;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    const image = imageRef.current;
    if (image) {
      context.drawImage(image, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      context.fillStyle = 'rgba(7, 11, 20, 0.12)';
      context.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    } else {
      context.fillStyle = '#0a1220';
      context.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    }

    const pixels = points.map((point) => ({
      x: point.x * CANVAS_WIDTH,
      y: point.y * CANVAS_HEIGHT,
    }));

    context.lineWidth = 2;
    context.strokeStyle = mode === 'line' ? '#fbbf24' : '#38bdf8';
    context.fillStyle = mode === 'line' ? 'rgba(251,191,36,0.16)' : 'rgba(56,189,248,0.16)';

    if (pixels.length > 0) {
      context.beginPath();
      context.moveTo(pixels[0]!.x, pixels[0]!.y);
      for (const point of pixels.slice(1)) context.lineTo(point.x, point.y);
      if (mode === 'polygon' && pixels.length >= 3) {
        context.closePath();
        context.fill();
      }
      context.stroke();
    }

    for (const [index, point] of pixels.entries()) {
      context.beginPath();
      context.arc(point.x, point.y, index === dragIndex ? 8 : 6, 0, Math.PI * 2);
      context.fillStyle = index === dragIndex ? '#34d399' : '#e8eefc';
      context.fill();
      context.strokeStyle = '#0ea5e9';
      context.stroke();
    }
  }, [points, mode, dragIndex, imageReady]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (disabled) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onEscape?.();
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (points.length === 0) return;
        event.preventDefault();
        onChange(points.slice(0, -1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [disabled, onEscape, onChange, points]);

  const positionOf = (event: ReactPointerEvent<HTMLCanvasElement>): Point => {
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (disabled) return;
    event.currentTarget.focus();
    const position = positionOf(event);
    const hit = points.findIndex(
      (point) =>
        Math.abs(point.x - position.x) <= HIT_RADIUS &&
        Math.abs(point.y - position.y) <= HIT_RADIUS,
    );

    if (hit >= 0) {
      setDragIndex(hit);
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }

    if (mode === 'line') {
      onChange(points.length >= 2 ? [position] : [...points, position]);
      return;
    }

    if (points.length >= maxPoints) return;
    onChange([...points, position]);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (disabled || dragIndex === null) return;
    const position = positionOf(event);
    const next = points.map((point, index) => (index === dragIndex ? position : point));
    onChange(next);
  };

  const endDrag = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (dragIndex === null) return;
    setDragIndex(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <div className="region-editor">
      <canvas
        ref={canvasRef}
        className={`region-canvas${disabled ? ' region-canvas-disabled' : ''}`}
        aria-label={label}
        role="img"
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      />
      <p className="muted small">
        {hint ??
          (mode === 'line'
            ? 'Click twice to set the line endpoints. Drag a point to adjust it.'
            : 'Click to add points. Drag a point to move it. Delete removes the last point; Esc resets.')}
      </p>
    </div>
  );
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}
