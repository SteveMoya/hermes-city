# Contribuir a agents.city

¡Gracias por querer ayudar! Lee antes el [README](README.md) y `docs/IMPLEMENTATION.md` (la
sección 12 recoge las decisiones de diseño y por qué se tomaron).

## Entorno

```bash
corepack enable && pnpm install
pnpm dev                                   # web con datos demo (sin Worker)
pnpm worker:migrate && pnpm worker:dev     # Worker local (copia worker/.dev.vars.example a worker/.dev.vars)
```

## Antes de abrir un pull request

```bash
pnpm exec astro check       # 0 errores, 0 avisos, 0 sugerencias
pnpm worker:check
pnpm test:unit
pnpm build && pnpm check:public
(cd connector && go vet ./... && go test -race ./...)
pnpm exec playwright test   # pruebas de punta a punta (WebGL por software)
```

## Reglas

- **Pruebas primero:** una corrección o regla nueva lleva una prueba que falle antes del cambio.
- TypeScript estricto, sin `any` ni `console.log`; comentarios y textos de la interfaz en español,
  identificadores en inglés.
- **Nada de métricas inventadas:** todo dato lleva su hora de medición (`measuredAt`).
- **Nada que identifique a personas o cuentas** en código, datos demo, tests, documentación o
  capturas: sin IPs reales, correos personales, rutas locales ni ids de cuenta (usa
  `vps-demo.example`, `example.com`, `<tu-subdominio>`). `pnpm check:public` lo comprueba.
- Los cambios de seguridad (autenticación, vista pública, terminal, connector) necesitan una nota
  en `docs/IMPLEMENTATION.md` §12 y pruebas que cubran el caso de ataque.
- Commits con [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`…).
- Las dependencias nuevas se justifican en el pull request.
