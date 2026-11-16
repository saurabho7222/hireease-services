"use client";

import { useEffect, useRef, useState } from "react";

interface AnimatedCounterProps {
  value: string;
  className?: string;
  duration?: number;
}

export function AnimatedCounter({ value, className = "", duration = 1200 }: AnimatedCounterProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const [displayValue, setDisplayValue] = useState(value);
  const hasAnimatedRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (mediaQuery.matches) {
      setDisplayValue(value);
      return;
    }

    // Match numbers like: "500+", "10+", "90+", "15,000+", "98.7%"
    const singleNumMatch = value.match(/^([^\d]*)(\d+(?:[.,]\d+)?)(.*)$/);
    if (!singleNumMatch) {
      setDisplayValue(value);
      return;
    }

    const prefix = singleNumMatch[1];
    const rawNumStr = singleNumMatch[2].replace(/,/g, "");
    const suffix = singleNumMatch[3];
    const targetNum = parseFloat(rawNumStr);
    const hasCommas = singleNumMatch[2].includes(",");
    const isFloat = rawNumStr.includes(".");
    const decimalPlaces = isFloat ? rawNumStr.split(".")[1].length : 0;

    if (isNaN(targetNum) || targetNum === 0) {
      setDisplayValue(value);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const [entry] = entries;
        if (entry.isIntersecting && !hasAnimatedRef.current) {
          hasAnimatedRef.current = true;
          const startTime = performance.now();

          const updateCounter = (currentTime: number) => {
            const elapsed = currentTime - startTime;
            const progress = Math.min(elapsed / duration, 1);
            // Ease-out cubic
            const easeOutProgress = 1 - Math.pow(1 - progress, 3);
            const currentNum = targetNum * easeOutProgress;

            let formattedNum = isFloat
              ? currentNum.toFixed(decimalPlaces)
              : Math.floor(currentNum).toString();

            if (hasCommas) {
              const parts = formattedNum.split(".");
              parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
              formattedNum = parts.join(".");
            }

            if (progress < 1) {
              setDisplayValue(`${prefix}${formattedNum}${suffix}`);
              requestAnimationFrame(updateCounter);
            } else {
              // Ensure the final state strictly matches the exact original value
              setDisplayValue(value);
            }
          };

          requestAnimationFrame(updateCounter);
          observer.disconnect();
        }
      },
      { threshold: 0.15 }
    );

    if (ref.current) {
      observer.observe(ref.current);
    }

    return () => observer.disconnect();
  }, [value, duration]);

  return (
    <span ref={ref} className={className}>
      {displayValue}
    </span>
  );
}
