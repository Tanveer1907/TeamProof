import React from 'react';

// Fine-line security printing inspired by the original Passport ellipse motif.
export function PassportMark() {
  return (
    <svg className="tp-mark" viewBox="-154 -154 308 308" fill="none" stroke="currentColor" aria-hidden="true">
      {Array.from({ length: 44 }, (_, i) => (
        <ellipse key={i} rx="146" ry="59" transform={`rotate(${i * 180 / 44})`} strokeWidth=".65" />
      ))}
      <circle r="52" strokeWidth="3" strokeDasharray="1 4.1" />
      <circle r="46" strokeWidth="1" />
      <path d="M0 -28 Q14 -18 24 -18 V-3 Q24 19 0 29 Q-24 19 -24 -3 V-18 Q-14 -18 0 -28 Z M-10 0 l7 7 14 -15"
        strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
