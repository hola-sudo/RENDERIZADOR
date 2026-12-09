import React, { useState } from 'react';
import { brand } from './landing/content';

interface LogoProps {
  /** 'mark' = solo el isotipo, para barras. 'full' = lockup con el texto. */
  variant?: 'mark' | 'full';
  /** Clases de tamaño. Para 'mark' conviene cuadrado: h-10 w-10. */
  className?: string;
}

/**
 * Logotipo de la marca, en un solo lugar para que cambiarlo sea un archivo.
 *
 * Si la imagen no carga —todavía no se sube a public/, se renombra, falla la
 * CDN— cae al monograma de texto en vez de dejar el ícono roto del navegador.
 * Una barra de navegación con una imagen rota se ve peor que una sin logo.
 */
const Logo: React.FC<LogoProps> = ({ variant = 'mark', className = 'h-10 w-10' }) => {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <span
        className={`flex shrink-0 items-center justify-center rounded-2xl bg-ink font-display text-[13px] font-extrabold text-bone ${className}`}
      >
        {brand.monogram}
      </span>
    );
  }

  return (
    <img
      src={variant === 'full' ? brand.logo.full : brand.logo.mark}
      alt={`${brand.name}${brand.nameAccent}`}
      className={`shrink-0 object-contain ${className}`}
      onError={() => setFailed(true)}
      decoding="async"
    />
  );
};

export default Logo;
