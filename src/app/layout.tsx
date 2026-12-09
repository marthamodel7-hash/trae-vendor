import type { Metadata } from 'next';
import { Archivo, Archivo_Black } from 'next/font/google';
import './globals.css';
import { ToastViewport } from '@/components/ui/overlay';

const archivo = Archivo({ subsets: ['latin'], weight: ['300', '400', '500', '600', '700'], variable: '--font-archivo', display: 'swap' });
const archivoBlack = Archivo_Black({ subsets: ['latin'], weight: '400', variable: '--font-archivo-black', display: 'swap' });

export const metadata: Metadata = {
  title: { default: 'Diesel Dolls — Vendor Portal', template: '%s · Vendor' },
  description: 'Diesel Dolls marketplace — vendor portal and seller applications.',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${archivo.variable} ${archivoBlack.variable}`}>
      <body className="min-h-screen bg-black font-sans text-white antialiased selection:bg-white selection:text-black">
        {children}
        <ToastViewport />
      </body>
    </html>
  );
}
