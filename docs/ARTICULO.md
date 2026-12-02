# Convertí mi infraestructura en un city builder

Tengo un VPS, un par de contenedores y un agente de IA que trabaja solo. Para saber cómo estaban,
abría una terminal y miraba. `htop`, `df -h`, `systemctl status`, tres ventanas para responder una
pregunta que debería contestarse sola: **¿está todo bien?**

Las tablas, los dashboards y las gráficas de líneas cuentan lo que ya pasó. El problema es que los
servidores viven en un estado continuo, y un estado se entiende mejor mirándolo que leyéndolo. Así
que hice lo que cualquier persona razonable: convertí la infraestructura en una ciudad en 3D. Cada
**edificio** es un servidor, cada **piso** es un departamento y cada **agente** es un sprite que
trabaja, piensa o descansa según lo que está haciendo de verdad.

Se llama **agents.city** y está en https://agents.stevemoya.me.

## La regla que hizo todo lo demás posible

Antes de escribir una línea de código decidí una regla: **nada de datos inventados**. Si una métrica
no se ha medido, no se dibuja; se dice que no hay telemetría. Si un servidor lleva más de tres
minutos sin latir, se apaga en la escena aunque el último dato lo pintara sano. Preferí una ciudad
incompleta y honesta a una ciudad bonita que miente.

Esa regla ordenó el resto: los datos reales mandan, la escena es una proyección de ellos, y cualquier
animación que se vea en pantalla tiene que poder explicarse con una fila de la base de datos.

## Cómo está hecho

Tres piezas, ninguna exótica:

1. **Un Worker de Cloudflare** (`hermes-city`) que sirve el sitio estático, la API REST y los
   WebSockets. Un solo despliegue, un solo dominio, cero CORS.
2. **Un Durable Object** (`WorldRoom`) que guarda el estado en vivo en memoria, aplica las reglas de
   alerta y escribe a **D1** por lotes. Es el único que puede decir «este edificio cambió».
3. **Un connector en Go** que se instala en cada servidor y abre una conexión **saliente** hacia el
   Worker. No hay que abrir puertos ni guardar claves SSH en Cloudflare: el servidor llama a casa cada
   15 segundos y cuenta lo que ve (CPU, disco, contenedores, y el estado de los agentes de Hermes que
   encuentre en `~/.hermes`).

Delante, Astro + React con Three.js. La escena está en islas `client:only`: no hay SSR, no hay
hidratación de una ciudad que solo existe en el navegador.

## Las decisiones que dolieron (y por qué las repetiría)

**Separar lo público de lo privado con una lista blanca.** La vista pública la puede abrir cualquiera:
recibe una proyección con ids opacos, «Servidor 1», «Servidor 2», en línea o sin conexión, y agentes
animados. Ni nombres, ni hosts, ni métricas, ni tareas. Lo que no está en la lista no se serializa,
así que un campo nuevo no se filtra por olvido: hay que añadirlo a propósito.

**La terminal web es de solo lectura por defecto.** Un panel que ejecuta comandos en tus servidores es
una superficie de ataque con ruedas. Empecé con una lista de comandos permitidos, sin PTY; la terminal
completa hay que habilitarla en el edificio, confirmarla en cada sesión y arrancar el connector con un
flag. Todo queda auditado con AES-GCM y se revoca al instante.

**Los agentes que descubre el connector solo cambian de sprite o de piso.** Si dejo renombrarlos a
mano, el siguiente ciclo de sincronización los sobrescribe y el usuario pierde el cambio sin enterarse.
Es mejor un 409 con una frase clara que un campo editable que miente. Esa regla y la de capacidad de
los pisos ahora tienen su propia batería de pruebas: son las dos formas de perder datos en silencio
que tenía la API.

## Lo que me enseñó la integración continua

El proyecto tiene e2e con Playwright sobre WebGL por software (SwiftShader), porque en CI no hay GPU.
Durante semanas el job fallaba de forma intermitente y mi primera hipótesis —«es lento»— era solo
media verdad. Subir el tiempo límite quitó tres de cinco fallos. Los otros dos tenían una causa
distinta: al iniciar sesión la app desmonta la ciudad y la vuelve a montar, y el armazón de
administración no existe hasta que llega el primer mundo. Con SwiftShader saturando el hilo
principal, eso tarda más de quince segundos.

Lo importante no fue el arreglo, sino cómo llegué a él: **reproduje el fallo en local saturando la CPU**
hasta verlo tres de tres veces, en vez de seguir adivinando. Y para el siguiente rojo, el job de CI
ahora publica `test-results/` con la instantánea de accesibilidad de cada fallo — antes subía un
directorio que ni siquiera existía, así que un rojo no dejaba ni una captura.

Dos trampas que apunté en el `AGENTS.md` para no volver a perder media hora: Astro 7 solo admite un
`astro preview` por proyecto, y `check:public` escanea también las notas de los planes, así que un
subdominio real escrito en un documento interno tumba el build.

## Lo que haría distinto

- **Los presets de ciudad son código.** Debían ser datos en `public/presets/*.json` y acabaron en
  `src/data/presets.ts`. Se nota en el objetivo de la fase: los packs de sprites sí se añaden sin
  recompilar; los presets, no.
- **El editor de aspecto lee el edificio una sola vez**, al abrirse. Funciona, pero si el edificio
  cambia por otra vía, el formulario se queda con lo viejo hasta cerrar y abrir.
- **Escribir las pruebas de los 409 al principio**, no al cerrar la fase. Son dos reglas que protegen
  datos; merecían haber nacido con ellas.

## Pruébalo en cinco minutos

Si tienes Docker:

```bash
git clone https://github.com/SteveMoya/hermes-city
cd hermes-city
docker compose up --build
```

Y abre `http://localhost:8787`: la ciudad demo con su API, sin Node, sin cuenta de Cloudflare y sin
credenciales. La administración está abierta solo en `127.0.0.1`, porque es una demo. `docker compose
down -v` la borra.

El código está en https://github.com/SteveMoya/hermes-city (MIT). Los documentos de producto y de
implementación están en `docs/`: qué se construye, por qué, y las decisiones de seguridad con su
razonamiento.

---

*Las capturas y el GIF de este artículo salen de la ciudad demo, generadas con
`node scripts/captures.mjs`. Ningún dato de una máquina real aparece en ellas.*
