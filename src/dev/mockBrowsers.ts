import type { InstalledBrowserInfo } from "../bindings";

// Small generated 64x64 PNGs for the browser preview. Real icons come from
// the OS in the app; Ladybird has none to exercise the globe fallback.
const ICONS = {
  chrome:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAADK0lEQVR42u1bPWgUQRROY2tpIQtiZymo4IIiRBBJRARZVEihgqkUXKzEUuxkETsLGyUgayzMETA/hSSihYUSULTURUjigWnUoCbjvuVW9sbbu9md9+bNhH3wQbidhHzfe+97s7tzQ0NNNNEEdawePRCkCFPEHYgS5NdhbeA66XAAWVVkgrhC2k8RIZAuA/xt30biHlK2q1SFZwX5/Y9OR8fvnxIGyXdVBCdxL0WSQgDuXR3mEiExXg0p4SAnngOq4P3Jg1wiCGNToxf5HLduHOMUgF6ElGRcRj4HcxVkBmk880WM3T3BLQB+JaiSz/Hk0pGtI0LH7UUVMI5FGR6GAElVAZjHYteI1N7k1CFvkSHW3yzVKX0Lx2L9VlAZeSpYOHfIBgHiquR9DPLyWPx25aL48XhCrD+fF3LAZ3AN1hCJ4BvrfRlT0WXx692SUA1YSyBEVEUANPJzn1+KugFVgSmCKvkQg/jo1LhY/t7+j1Tr7U8x/mBN7Lv5Vey8tpwBfobP4JocG6sron12FEuE0Jj5yeSBXJF0GWCNLASIYMwMKcoesjuIuAz4HYp2QN3z98KFueva5MtEQDLGgLT/l9ofu8q+LvkcxXaA6UDqA7r9L2dfpedVPAG5CmIyASY+tFCz36sKYLNEKQCa+en0fj8vwDBDMgGwy7+sDZwQAIt8jkaAQvye36YF51vAWgFMmODmyiSpANaPwY1Pd3QFiJ3eCP15fZhUAKu3wptrr7TLP0Xo7M0QQvYBgZO3wxjm19cAbX4gItYTFPJ9+9/WR2IZ+cXdWAKETj0UxSp75fKneiw+++JM5uDKxNO1SIZXRMTyYuT85PC/fwJIwUYGMtsr23CNgHgOn+XV2JtnO6gI4ZofxcvR20/32kAe4LG8Hv8yu90G8npnCesekHjY2mMDeb0DEnVbYSQecbv0de8RZqZ32UCe56RYcextGfJVRqMFxkdzUFKlEiwYe3znhcH4mLNv9is28nF5xrGXoLl93c0S49jj+8JEMSADYD4mjY41632E8CErlBmvfFfHKEaIVBWx8pMci8UICoLEA8jGnbVuf3GyiSbciL9s1c6VDymGAgAAAABJRU5ErkJggg==",
  safari:
    "data:image/png;base64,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",
  helium:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAADZklEQVR42u1bu47TQBTdD8mPpCHLI4rjRLtapBQgGgoKqEi3EgUlzcrlShSI3gW/wC9QIVEiymSjFUKL0Go1+MQzzngyY98ZJ87u5o50pciZ17mPc6/t8cEBN27ctt0eRLNJL5pNM0l7w0yimbBK/h9kijF3HfRUgsmAzcWhlIc1ovphjFRMirnuCuhutuEEGy8BjufikZTH8UWlqH4YU1JIrowEa9xG4B3p3gXoEuDRhXgipV8jqh/GlBRSeEbhFZ3bAj4xgeugAWowWog4XoijYS5PI7uo/9EXY/oWZeiKwNq7tvovE7gOepwBOYncgOsEY8emMkxFZHto3Rskq+dWX7roCniUbfZ4GA7aJZgz0hSBNbG24ofWssYSfOZ+ptUHmRxtAbgtTAYWb5AhMdk2+LQEXlo9bujqIaGBNfuSHwwlpK1YXrl8G1av8oZVSGzRE2zgBzsGbwuJrShBsv0a+JNo9+D1kFhTQk6MzbODSnV6zDe1/Ms3v8Xrd39KgmubCAfFCSpFNi5yVKoD44aCf/7sUrw9uxIfvl6L85+iUtAHfTEmWAlaigwulpauX8R97l5gXl/gp5/+1oJ2Ccb6KgJ7LOqEFR90Qlw/PWwQ93Dr5NtNMHglmANzhfKBDIXU1/pdZf0Q13//5V9j4KZgzqBQWHlB18f6iW59lKCbBI8+iHNFgPhNHUfdB/ZseEHio4CS9am1fRUIkBvFldGniiypSjg2vSDDRH6So6e9wYge865Nw8K+jI4xrvmonIC962mR9GTJJL9xTGN7G+HhWkg629S843jhT4am+1OY35XqmoDXleBKkZSM4BUGec0vCx+i+7s2GOL2vuFAUbAKA2Dq5WEwqbL+VHd/SuFj2xxIrGrM549X4sf3a6EafuNa1RgbMVKUHK+HwZQc/5Tcb9uYi6RevbgU89mNcDX8hz5Ukq1TtKoJyDyAFxO+xY/NNV19q8DrStjEWhVFUUomQMpdHTVPw8WpzRUOtjqDchdJJkJfBdjc0hWXeszXNfSl8g2lJmhVAa4N+bam67ECOARaUMD9I0FOg/teCO17Kbz3N0N7fzvMD0T4kRg/FOXH4vxihF+N8ctRfj3OByT4iAwfkuJjcnxQko/K8mFpPi7PH0zwJzP80RR/NscfTnLjdq/bf37aeZXEY7XpAAAAAElFTkSuQmCC",
  firefox:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAADu0lEQVR42u1bPW/UQBDND7mOECiQ0iEdDQU0oDQgmYqP6tKhyAUSBWXK6Co6OuiODkQTUaWkQVAgpUT3D4gSESVi8Tvdnny+md2d/fBHzpZec2ev/d7OzI5nxxsb/dEf/ZH6+PPkWlYgLzCZQzHQ/+PcrOukcwtZV8wE6QrpYYFxBNIcMPawjcQHkWZbYhWDtpAf10h8xSKanvVpCmKnr26rk9Et1/OntVvDPKonnd2Lz0/V5dFI/X37wFWM7MqQL4ugfr+e4fzDYxchstTkJ3X7eVkEABZhC5Cdn3mbCP9+7tmsIbsy5DkRgLP9u+lFmEd71QZ4iDCIIUCUpe7k+aY6e3ldXexvqcuDG0q9u7kE/Ib/cA7OJccozB7mLxBh2niSczraJAnbgGtwLZUjVAWwiDCOavqYBYvZLWbchzglRNUisBJQIhgC4yDaklc2QS5RgRmHEq8CY5bvgXtXBcCzRVka5291KwNxymsxYBnnb7aik9fA2GVLpJ7DkCcMg3yfu+ESDneSkadEQHYocIWxRICVAbibLfDtmZ3A+22lvtxX6uiRUr92l4Hf8B/OEbgDtSrgWSkOkkqObPaP9+zkvz5cJc0B51rG04FRGBBzr+Bn8v0ZPt4xz/r3F+7kNXCNwRqwOpisgIkFEy/zpyLuAj9245N3FEHnCVRugGcWuwGV81vN3zT7IeTLIjhYAZUmM26QifwfS5uX70t8PiAmlJOkqiswCVsu8n9KWWvkh9nGIq/BuEJ5RcCMl90Vzy6KA2IBPt2jBcByFlsAjEncCy9QVNCGNfgIYEx9nf2fWudDgTEtccAVIgGMAZDz/9jkNZj7JRUAZsRhLQQwoRdg3QVgCx4dDoKiuj+WoDYug977BlIB2MpPQ4lQDAFyaaW3TamwI/KoGyDGwmeNL0MCZOLXYVvZu+nX4SgBMGQD1GgFNRREovi/bxywxoLEJbFo/h/iBs57AQmKolHNP3RLLOWeAFUWT9ZPxG2MOCVHB9vpBDjckfQO+W+M+ARDFCYXewcuewRSFGNy9f4owc+nL0CTJosmqBeaCqauwBjFWA5dIfH7BLhYwO3Ts2VzHyFwDa51a4RI10vINUgYq8VcBRmugToiJQh+w38453hZXKa259RDmLRFRiyCBxoxfck7QkoRAsnX1ykmigldJO+6NFo3Ueshn6ZR0vWVGQ9u7SXo2sz71A1AAhZh3FkmdnRbT96nXV53lun9BCpehCx1jX48sbYfTPSfzPQfTfWfzfUfTvZHf3T/+A88t4QDpB3afAAAAABJRU5ErkJggg==",
  arc:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAET0lEQVR42uWbaVNURxSGzw/hj/AHprvvdz7JH8juTVJZKkuZZZJUFrKUSO5oXNHIGJUoBhFwuZoBdFAWHUZmBGVYxEtAGARMPry5TSYWKW+jt4dLZei3qj+ffk53nz7dVS/Rc2jBaqietxrqHlo/JucsB7P+mLES8KzdeCD2YFr8hCmxF5NiHybEfoyLAxjzxz1xEHfFIYyKRtwRh5EXR5ATP2NYHEVWNGFIJJHxxy1xDIPiFwyI4+gXJ9AnTuK6aEav+BVpcQrX/NEjTqNbtKBLnEFK/IYrohWXxVm4vA2X+Dlc8Md53o5O3pns4J115/j5aipXRaveLlq7Cj48fHj8/+E74MPDh0cbv4Cz/GKhlV+yQ4MvWvVV/kj58KhgePjwOMNdtHA3dZpfrnou+EfWzhofHlsIHj48TvEraOa/15gMj5M8hRO8q2a9bb/V4XGcd+MY76kKSkDKEHgk+dVUULU3BR5N/jjKr9lrElDRV50OPI7wdGFtk2MaPA7zXjTy69VU6vBMhMchfqOOKqO9jQQeB3lfkkyFP8D7sJ/3g0yG38cHQCbD75UJMBl+Dx8EmQy/m98EmQyfYLdAJsM7LAMyGb6BDYFMht/FsiCT4evZbZDJ8DvZMMhk+B9kAkyG/57lQCbDf8fyIB34rO1CpX67KzL4dntIGbfFzoeG/5bdAemsfCFxM3ASC0Nzka+8l1kMjN3jTIaG/4aNgHS2/aw7ETiJkUQ28m2fdsaDY7vzoeG/ZqMgnTP/2FsOnEQm3hf5mXfjo4GxF70/Q8N/xe6CdAqeSptV8FQKC/8luwfSqfYqbVa1Vyks/BdsDKRz1am0WVedSmHhP2cFkM49r9Jm3fMqhYX/TCZAp8lZURTBgfhg5PCd8bHA2EXvr9DwcTYO0unwPHcqcBK3nVzkHV63Exw75xZDw3/CJkA67W3eyQZOYi4zH3l7O51ZCoztOl5o+I/ZJEint++1ryrPYZd9IzL45u0jyrhN2wuh4T9iUyDdh82Kt6LcBVE9bO4rVl+efx34Hew+SPdVN+wMK1cjHR/acPj2T8fVDZgzowX/IZsGlfOkXVbsAqm22vSGwTduUydbrr4u/AfsAaic93zWySsntuQ9Rmtt74bAyz5fpYv+6uvCv888ULmfGevtgtWiGM9Fsu1Xn9/+6pcD/55MQLk/OR21PXiWZjLF1c+MMNVeVfDWKrFtrCz4d9kMqBK/sco582vh32F/gEyGf5vNgkyGf4vNgUyGf5M9BJkM/wabB5kM/3psAWQyvB0rgkyGf00moOSxMRL+1dhikkoGIxPh8UrsUR1Jd5Wh8Hg5tvSPs6zkrjINvvDELyCtZYbB46XY8n/tdCVrmRHwL8aWU095hqSvzhB4OYI9hNJXt9XhX4itrO8dlL46Y+H/lfTVSWvZVjrzym2/nqS1TLqrKvmqe6ra60i6q6TBSHpsKqG9lR3ekybnGfobAvZcWvjbn/oAAAAASUVORK5CYII=",
} as const;

const BROWSERS: InstalledBrowserInfo[] = [
  {
    appId: "company.thebrowser.Browser",
    name: "Arc",
    kind: "chromium",
    icon: ICONS.arc,
    capability: "sites",
    needsRestart: false,
  },
  {
    appId: "org.mozilla.firefox",
    name: "Firefox",
    kind: "firefox",
    icon: ICONS.firefox,
    capability: "sites",
    needsRestart: false,
  },
  {
    appId: "com.google.Chrome",
    name: "Google Chrome",
    kind: "chromium",
    icon: ICONS.chrome,
    capability: "sites",
    needsRestart: false,
  },
  {
    appId: "net.imput.helium",
    name: "Helium",
    kind: "chromium",
    icon: ICONS.helium,
    capability: "sites",
    needsRestart: false,
  },
  {
    appId: "org.ladybird.Ladybird",
    name: "Ladybird",
    kind: "ladybird",
    icon: null,
    capability: "titlesOnly",
    needsRestart: false,
  },
  {
    appId: "com.apple.Safari",
    name: "Safari",
    kind: "safari",
    icon: ICONS.safari,
    capability: "sites",
    needsRestart: false,
  },
];

/** Installed browsers for the preview; `?browsers=none` empties the list. */
export function mockInstalledBrowsers(
  params: URLSearchParams,
  refresh = false,
): InstalledBrowserInfo[] {
  if (params.get("browsers") === "none") return [];
  const list = BROWSERS.map((browser) => ({ ...browser }));
  if (params.get("browsers") === "discover" && refresh) {
    list.push({
      appId: "com.brave.Browser",
      name: "Brave",
      kind: "chromium",
      icon: null,
      capability: "sites",
      needsRestart: false,
    });
  }
  return list;
}

/** `?browsers=slow` holds browser discovery open so the skeleton is visible. */
export function mockBrowserDelay(params: URLSearchParams): number {
  return params.get("browsers") === "slow" ? 1200 : 0;
}
