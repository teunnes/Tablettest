# Tablet Dashboard — Homey-app

Deze app zet het dashboard op je Homey. Open daarna op elke tablet of telefoon (thuis, op je wifi):

    http://<IP-adres-van-je-Homey>:8090

Geen API-sleutel, geen Spotify-login per apparaat: alles staat centraal in de app.

## Installeren (eenmalig, op je Windows-pc)

1. Installeer **Node.js** (LTS) van https://nodejs.org en herstart daarna je opdrachtprompt.
2. Open **Opdrachtprompt** en voer uit:

       npm install --global homey
       git clone https://github.com/teunnes/Tablettest.git
       cd Tablettest\homey-app
       npm install
       homey login
       homey app install

   `homey login` opent je browser om in te loggen met je Homey-account.
   `homey app install` zet de app op je Homey (kies je Homey als het gevraagd wordt).

3. Zoek het IP-adres van je Homey op (Homey-app → Instellingen → Algemeen) en open
   `http://<dat-ip-adres>:8090` op je tablet.

## Spotify (eenmalig)

Open het dashboard, tik op **Spotify koppelen**, vul je Client ID in en log in.
De login gaat even via `https://teunnes.github.io/Tablettest/` (Spotify wil een https-adres)
en komt dan terug op je Homey. Die Redirect URI staat al in je Spotify-app.
Daarna hebben alle apparaten Spotify.

## Bijwerken

Het dashboard haalt zelf elk uur de nieuwste versie van GitHub op; daarvoor hoef je niets te doen.
Alleen als de app zelf verandert: `git pull` in de map en opnieuw `homey app install`.
