# Maintainer: omega23gamma <omega23gamma@users.noreply.github.com>
_pkgname=inference-atlas
pkgname=${_pkgname}
pkgver=0.5.3
pkgrel=1
pkgdesc="Live hardware + LLM inference visualization for Omarchy (Claude design language)"
arch=('x86_64')
url="https://github.com/pmunos3/${_pkgname}"
license=('MIT')
depends=('bun' 'lsblk' 'dmidecode')
optdepends=('nvidia-utils: NVIDIA GPU telemetry via nvidia-smi'
            'lm-sensors: hwmon temperature sources')
makedepends=('git')
options=('!debug')
source=("${url}/archive/refs/tags/v${pkgver}.tar.gz")
sha256sums=('a998e1826528f381f878c271f00e3cc1e555718488ed0782807a8574c73e9809')

build() {
  cd "${srcdir}/${_pkgname}-${pkgver}"
  bun install
  bun build src/index.ts --compile --outfile "${srcdir}/${_pkgname}"
}

package() {
  install -Dm755 "${srcdir}/${_pkgname}" "${pkgdir}/usr/bin/${_pkgname}"
  install -Dm644 "${srcdir}/${_pkgname}-${pkgver}/share/${_pkgname}.desktop" \
    "${pkgdir}/usr/share/applications/${_pkgname}.desktop"
  install -Dm644 "${srcdir}/${_pkgname}-${pkgver}/share/${_pkgname}.svg" \
    "${pkgdir}/usr/share/icons/hicolor/scalable/apps/${_pkgname}.svg"
  install -Dm644 "${srcdir}/${_pkgname}-${pkgver}/LICENSE" \
    "${pkgdir}/usr/share/licenses/${_pkgname}/LICENSE"
  # RAPL energy counters are root-owned 0400 by default; ship the udev rule
  # so packaged installs get readable CPU package power out of the box.
  install -Dm644 "${srcdir}/${_pkgname}-${pkgver}/share/99-inference-atlas-rapl.rules" \
    "${pkgdir}/usr/lib/udev/rules.d/99-inference-atlas-rapl.rules"
}
