import React, { useState } from 'react';
import { brand } from './landing/content';

interface LogoProps {
  /** 'mark' = solo el isotipo, para barras. 'full' = lockup con el texto. */
  variant?: 'mark' | 'full';
  /**
   * Clases de tamaño. El isotipo es apaisado (1.63:1), así que se le da el
   * alto y el ancho se ajusta solo: `h-9 w-auto`.
   */
  className?: string;
}

/**
 * Logotipo de la marca, en un solo lugar para que cambiarlo sea un archivo.
 *
 * Si la imagen no carga —todavía no se sube a public/, se renombra, falla la
 * CDN— cae al monograma de texto en vez de dejar el ícono roto del navegador.
 * Una barra de navegación con una imagen rota se ve peor que una sin logo.
 */
const Logo: React.FC<LogoProps> = ({ variant = 'mark', className = 'h-9 w-auto' }) => {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <span
        className={`flex aspect-square shrink-0 items-center justify-center rounded-2xl bg-ink font-display text-[13px] font-extrabold text-bone ${className}`}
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
