# Camball

Juego multijugador estilo HaxBall para abrir en el puerto `4200` y compartir por ngrok.

## Comandos

```bash
npm install
npm start
```

En otra terminal:

```bash
npm run ngrok
```

Luego comparte:

```text
https://flying-pleasing-stag.ngrok-free.app
```

## Controles

- Movimiento: `WASD` o flechas.
- Patear: mantén `Espacio` para cargar y suelta para disparar.
- En celular aparece joystick y boton de kick.

## Chat

- `/start` inicia con los ajustes actuales del panel.
- `/start1` inicia un partido de 1 minuto.
- `/start0,1` inicia un partido de 0,1 minutos, es decir 6 segundos.
- `/startt0,1` tambien funciona como alias.
- `/start2` inicia un partido de 2 minutos.
- `/start10` inicia un partido de 10 minutos.
- `/limit5` cambia el limite a 5 goles. `/limit0` quita el limite.
- `/imagen https://...` cambia el cesped por una imagen.
- `/imagen off` vuelve al cesped generado.
- `/imagen reset` tambien vuelve al cesped generado.
- `/stop` detiene el partido, deja el tiempo en 0 y reinicia los marcadores.

## Panel de partido

- Minutos define cuanto dura el partido.
- Goles define limite de goles. Usa `0` para jugar solo por tiempo.
- Iniciar reinicia marcador y arranca el partido.
- Stop detiene el partido y reinicia marcador, pelota y posiciones.
