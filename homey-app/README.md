# Tablet Dashboard — Homey-app

Deze app zet het dashboard op je Homey. Open daarna op elke tablet of telefoon (thuis, op je wifi):

    http://<IP-adres-van-je-Homey>:8090

Geen API-sleutel nodig om te beginnen, geen Spotify-login per apparaat: alles staat centraal in de app.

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

4. Koppel de tablet met een code (zie hieronder).

## Apparaten koppelen

Alleen apparaten die je hebt gekoppeld kunnen het dashboard openen en je Homey ermee bedienen.
Elk ander apparaat op je wifi krijgt alleen het koppelscherm te zien.

1. Open in de Homey-app de instellingen van **Tablet Dashboard** en tik op **Apparaat koppelen**.
2. Typ de code van 6 cijfers op de tablet, of scan de QR-code met een telefoon.

Een code geldt 10 minuten en voor één apparaat. Koppelen hoeft maar één keer; daarna onthoudt het apparaat het
met een cookie. Opnieuw koppelen is alleen nodig als de browser of Fully Kiosk zijn cookies wist, als het adres van je
Homey verandert, of als een apparaat 400 dagen niet is gebruikt.

Op dezelfde plek staan alle gekoppelde apparaten. Is een tablet kwijt of weg, tik dan op **Ontkoppelen**:
hij gaat meteen naar het koppelscherm.

Goed om te weten: het dashboard gebruikt `http`, zonder versleuteling. Iemand die het verkeer op je wifi kan
afluisteren, kan dus meelezen. Geef gasten daarom liever je gastnetwerk.

## Spotify (eenmalig)

Open het dashboard, tik op **Spotify koppelen**, vul je Client ID in en log in.
De login gaat even via `https://teunnes.github.io/Tablettest/` (Spotify wil een https-adres)
en komt dan terug op je Homey. Die Redirect URI staat al in je Spotify-app.
Daarna hebben alle apparaten Spotify.

## Eigen API-sleutel (als je meer wilt)

Homey laat een app niet alles doen. Met een sleutel die je zelf maakt kan het dashboard ook:
afval afvinken (een variabele wijzigen), flows en sferen starten, een stofzuiger per kamer sturen,
aanwezigheid aanpassen en de meldingen van Homey lezen.

1. Maak in Homey een sleutel bij **Instellingen → API-sleutels**. Geef alleen de rechten die je nodig hebt.
2. Plak hem in de Homey-app bij de instellingen van **Tablet Dashboard → Eigen API-sleutel**.
3. Je ziet daarna per onderdeel of de sleutel het mag. De test verandert niets in je huis.

De sleutel blijft op je Homey. Tablets krijgen hem niet, en hij werkt alleen voor de onderdelen hierboven.
Verwijder je hem hier, verwijder hem dan ook in Homey.

## Flowkaarten

De app voegt kaarten toe aan Homey-flows:

- **Als:** *Knop op het dashboard is ingedrukt* — maak eerst een knop-tegel (+ Tegel → Knop).
- **En:** *Nachtmodus is (niet) aan*.
- **Dan:**
  - *Toon een melding op de tablet* — tekst, icoon, kleur, en hoe lang (blijft staan, groot venster, 10 min, 1 uur, tot middernacht).
  - *Verwijder meldingen van de tablet* (alle, of die een bepaalde tekst bevatten).
  - *Zet een bericht op de tijdlijn* van het dashboard.
  - *Ga naar pagina…*
  - *Zet de nachtmodus aan / uit / automatisch*.
  - *Zet het scherm van de tablet aan*.
  - *Laat de tablet iets zeggen* (Fully Kiosk of de browser).
  - *Herlaad alle dashboards*.

Meldingen staan in de app zelf: elke tablet ziet ze, en wegtikken op één tablet haalt ze overal weg.

### Meldingen van Homey op de tijdlijn

Homey laat apps zijn tijdlijn niet lezen. Met één flow komen nieuwe meldingen toch op de tijdlijn-tegel:

- **Als:** *Een notificatie is gemaakt* (bij Notificaties).
- **Dan:** *Zet een bericht op de tijdlijn* (bij Tablet Dashboard), met het label *Bericht* als tekst.

Meldingen van vóór deze flow komen er niet meer bij. De app bewaart de laatste 60.

## Bijwerken

Het dashboard haalt zelf elk uur de nieuwste versie van GitHub op; daarvoor hoef je niets te doen.
Tablets herladen zichzelf zodra er een nieuwe versie is en niemand het scherm gebruikt (klokscherm, of 5 minuten niet aangeraakt).
Alleen als de app zelf verandert: `git pull` in de map en opnieuw `homey app install`.
