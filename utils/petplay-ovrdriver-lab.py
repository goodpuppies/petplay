#!/usr/bin/env python3
"""Scoped Linux synthetic-HMD session. No installation or permanent driver registration.

Run: python3 utils/petplay-ovrdriver-lab.py run --seconds 30
Recover after interruption: python3 utils/petplay-ovrdriver-lab.py recover
Original bytes are saved before mutation; recovery requires SteamVR to be stopped.
"""
import argparse
import base64
import json
import os
from pathlib import Path
import signal
import subprocess
import time
import tempfile

ROOT = Path(__file__).resolve().parents[1]
STEAM = Path.home() / '.local/share/Steam'
SETTINGS = STEAM / 'config/steamvr.vrsettings'
PATHS = Path.home() / '.config/openvr/openvrpaths.vrpath'
SESSION = ROOT / 'logs/ovrdriver-lab'
BACKUP = SESSION / 'restore.json'
RUNTIME_NAMES = ('vrmonitor', 'vrserver', 'vrcompositor', 'vrstartup', 'steamvr_room_se')


class RuntimeLogWatch:
    """Inspect only this session's new log bytes, including log replacement/truncation."""
    def __init__(self, paths):
        self.positions = {}
        self.tails = {}
        for path in paths:
            try:
                stat = path.stat()
                self.positions[path] = (stat.st_ino, stat.st_size)
            except FileNotFoundError:
                self.positions[path] = (0, 0)

    def check(self):
        for path, (inode, offset) in list(self.positions.items()):
            try:
                stat = path.stat()
                if stat.st_ino != inode or stat.st_size < offset:
                    offset = 0
                    self.tails[path] = ''
                with path.open('rb') as log:
                    log.seek(offset)
                    data = log.read()
                    self.positions[path] = (stat.st_ino, log.tell())
            except FileNotFoundError:
                continue
            text = self.tails.get(path, '') + data.decode(errors='replace')
            self.tails[path] = text[-256:]
            for failure in ('VK_ERROR_DEVICE_LOST', 'vkerror=-4',
                            'context is guilty of a hard recovery',
                            'Unexpected failure when checking for timeline signal',
                            'panic: attempt to use null value',
                            'PetPlay capture: Vulkan failure'):
                if failure in text:
                    raise RuntimeError(f'GPU/runtime failure in {path.name}: {failure}; stopping lab')


def pids(name):
    result = subprocess.run(['pgrep', '-x', name], capture_output=True, text=True)
    if result.returncode not in (0, 1):
        raise RuntimeError(result.stderr)
    found = []
    for value in result.stdout.split():
        try:
            # A dead child awaiting waitpid has no runtime state or device ownership.
            if Path(f'/proc/{value}/stat').read_text().rsplit(')', 1)[1].split()[0] != 'Z':
                found.append(int(value))
        except FileNotFoundError:
            pass
    return found


def running():
    return [(name, pid) for name in RUNTIME_NAMES for pid in pids(name)]


def stop():
    # Let vrserver coordinate clients and shared-image release before terminating
    # vrcompositor. Simultaneous SIGTERM can strand resource-release IPC.
    for name in ('steamvr_room_se', 'vrstartup', 'vrmonitor', 'vrserver'):
        for pid in pids(name):
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
    deadline = time.monotonic() + 15
    while running() and time.monotonic() < deadline:
        time.sleep(.2)
    if not running():
        return
    # A compositor left after the server has exited cannot service a session.
    # Keep the failed-stop backup if the server itself remains alive.
    if not pids('vrserver'):
        for pid in pids('vrcompositor'):
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        deadline = time.monotonic() + 5
        while running() and time.monotonic() < deadline:
            time.sleep(.2)
    if running():
        raise RuntimeError(f'SteamVR still running; leave synthetic configuration in place: {running()}')


def atomic_write(path, data):
    temporary = path.with_name(path.name + '.petplay-lab-tmp')
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    with temporary.open('wb') as file:
        os.fchmod(file.fileno(), mode)
        file.write(data)
        file.flush()
        os.fsync(file.fileno())
    os.replace(temporary, path)


def restore():
    if running():
        raise RuntimeError('Stop SteamVR before recovery; physical-driver settings must not change live')
    if not BACKUP.exists():
        print('No pending lab recovery')
        return
    data = json.loads(BACKUP.read_text())
    expected = {str(SETTINGS), str(PATHS)}
    if set(data) != expected:
        raise RuntimeError('Unexpected recovery paths')
    for path, content in data.items():
        atomic_write(Path(path), base64.b64decode(content, validate=True))
    BACKUP.rename(SESSION / 'restored.json')
    print('Restored original settings and external-driver registrations; SteamVR remains off', flush=True)


def prepare(direct_server=False, disable_async=False, driver_direct=False, real_hmd=False, touch_controllers=False, display_profile=None, virtual_display=None):
    # Touch emulation lets applications' shipped Touch bindings drive the synthetic hands.
    controller_type = 'oculus_touch' if touch_controllers else 'petplay_synthetic'
    if running():
        raise RuntimeError('Stop SteamVR before starting a synthetic-only session')
    if BACKUP.exists():
        raise RuntimeError('Pending recovery exists; run recover first')
    driver = ROOT / 'submodules/petplay_ovrdriver/zig-out/petplay'
    if not (driver / 'bin/linux64/driver_petplay.so').is_file():
        raise RuntimeError('Build the driver first')
    SESSION.mkdir(parents=True, exist_ok=True, mode=0o700)
    originals = {str(p): base64.b64encode(p.read_bytes()).decode() for p in (SETTINGS, PATHS)}
    fd = os.open(BACKUP, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as backup:
        backup.write(json.dumps(originals, indent=2).encode())
        backup.flush()
        os.fsync(backup.fileno())
    try:
        settings = json.loads(SETTINGS.read_text())
        vr = settings.setdefault('steamvr', {})
        if real_hmd:
            # A separate scoped manifest loads the controller provider without
            # claiming display redirection or modifying the installed package.
            hybrid = SESSION / 'controller-driver'
            hybrid.mkdir(exist_ok=True)
            for name in ('bin', 'resources'):
                link = hybrid / name
                if not link.exists():
                    link.symlink_to(driver / name, target_is_directory=True)
            manifest = json.loads((driver / 'driver.vrdrivermanifest').read_text())
            manifest.update(alwaysActivate=True, redirectsDisplay=False)
            atomic_write(hybrid / 'driver.vrdrivermanifest', (json.dumps(manifest, indent=2) + '\n').encode())
            vr.pop('forcedDriver', None)
            vr['activateMultipleDrivers'] = True
            settings.setdefault('driver_petplay', {}).update(enable=True, syntheticHmd=False,
                syntheticControllers=True, driverDirect=False, socketDirectory=str(SESSION / 'ipc'),
                syntheticControllerType=controller_type)
            paths = json.loads(PATHS.read_text())
            paths['external_drivers'] = list(dict.fromkeys([*paths.get('external_drivers', []), str(hybrid)]))
            atomic_write(SETTINGS, (json.dumps(settings, indent=2) + '\n').encode())
            atomic_write(PATHS, (json.dumps(paths, indent=2) + '\n').encode())
            return
        vr.update(forcedDriver='petplay', activateMultipleDrivers=False,
                  displayDebug=not driver_direct, directMode=driver_direct, enableHomeApp=False,
                  allowFallbackMirrorWindowLinux=True)
        if disable_async:
            vr["enableLinuxVulkanAsync"] = False
        if direct_server:
            vr.update(startCompositorFromAppLaunch=False, startMonitorFromAppLaunch=False,
                      startDashboardFromAppLaunch=False, startOverlayAppsFromDashboard=False)
        # A fixed synthetic head has no physical activity/proximity sensor. Keep
        # only this scoped synthetic session awake; exact user settings restore.
        settings.setdefault('power', {}).update(pauseCompositorOnStandby=False,
                                                turnOffScreensTimeout=3600.0,
                                                turnOffControllersTimeout=3600.0)
        settings.setdefault('driver_petplay', {}).update(enable=True, syntheticHmd=True, syntheticControllers=True, driverDirect=driver_direct, virtualDisplay=False, socketDirectory=str(SESSION / 'ipc'), syntheticControllerType=controller_type,
                                                         # Rebuilds of the driver are swapped in live (HOT-RELOAD.md).
                                                         hotReload=True)
        if virtual_display:
            # Stop asking for debug mode and claim to be a real direct-mode panel, so the
            # compositor looks for a DRM connector with these EDID identifiers instead of
            # publishing only a mirror swapchain. See PRESENT-BOUNDARY.md.
            settings['driver_petplay'].update(virtualDisplay=True,
                                              edidVid=virtual_display['vid'],
                                              edidPid=virtual_display['pid'])
            settings.setdefault('direct_mode', {}).update(enable=True,
                                                          edidVid=virtual_display['vid'],
                                                          edidPid=virtual_display['pid'])
            vr['directMode'] = True
            vr['displayDebug'] = False
        for key in ('renderWidth', 'renderHeight', 'displayEyeWidth', 'displayEyeHeight',
                    'refreshHz', 'ipdMeters', 'maxSwapchainMiB',
                    'fovTanLeft', 'fovTanRight', 'fovTanUp', 'fovTanDown', 'passthroughKeyRgb', 'framePassthrough'):
            settings['driver_petplay'].pop(key, None)
        if display_profile:
            settings['driver_petplay'].update(display_profile['driver_petplay'])
            if 'camera' in display_profile:
                settings.setdefault('camera', {}).update(display_profile['camera'])
            vr.update(supersampleManualOverride=True, supersampleScale=1.0,
                      maxRecommendedResolution=8192, renderTargetMultiplier=1.0)
            atomic_write(SESSION / 'display-profile.json', (json.dumps(display_profile, indent=2) + '\n').encode())
        # Explicitly disable every bundled physical/remote driver, in addition to forcedDriver.
        runtime = Path(json.loads(PATHS.read_text())['runtime'][0])
        for folder in (runtime / 'drivers').iterdir():
            if folder.is_dir() and folder.name != 'petplay':
                settings.setdefault('driver_' + folder.name, {})['enable'] = False
        paths = json.loads(PATHS.read_text())
        if virtual_display:
            # Keep the installed package intact; this session has a DRM panel rather
            # than an IVRVirtualDisplay compositor plugin.
            panel = SESSION / 'panel-driver'
            panel.mkdir(exist_ok=True)
            for name in ('bin', 'resources'):
                link = panel / name
                if not link.exists():
                    link.symlink_to(driver / name, target_is_directory=True)
            manifest = json.loads((driver / 'driver.vrdrivermanifest').read_text())
            manifest['redirectsDisplay'] = False
            atomic_write(panel / 'driver.vrdrivermanifest', (json.dumps(manifest, indent=2) + '\n').encode())
            driver = panel
        paths['external_drivers'] = [str(driver)]
        atomic_write(SETTINGS, (json.dumps(settings, indent=2) + '\n').encode())
        atomic_write(PATHS, (json.dumps(paths, indent=2) + '\n').encode())
    except BaseException:
        restore()
        raise


def desktop_env():
    env = dict(os.environ)
    # Copy only desktop connection variables, never arbitrary Steam process secrets.
    candidates = pids('steam')
    for pid in candidates:
        try:
            entries = Path(f'/proc/{pid}/environ').read_bytes().split(b'\0')
        except OSError:
            continue
        found = {}
        for entry in entries:
            key, _, value = entry.partition(b'=')
            if key in (b'DISPLAY', b'XAUTHORITY', b'XDG_RUNTIME_DIR', b'WAYLAND_DISPLAY', b'DBUS_SESSION_BUS_ADDRESS'):
                found[key.decode()] = value.decode()
        # A Steam process from an earlier desktop session names an X login file that is gone.
        if found.get('XAUTHORITY') and not Path(found['XAUTHORITY']).exists():
            continue
        if found.get('DISPLAY'):
            return {**env, **found}
    if not env.get('DISPLAY'):
        raise RuntimeError('No desktop DISPLAY available')
    return env


def interrupted(signum, frame):
    raise KeyboardInterrupt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('run', 'recover'))
    parser.add_argument('--real-hmd', action='store_true', help='Keep physical headset/display configuration; add only synthetic controllers')
    parser.add_argument('--x11-compositor', action='store_true', help='Retry a failed compositor under X11 without Wayland display variables')
    parser.add_argument('--guard-monitor', action='store_true', help='Start an owned monitor with -nokillprocess before later Steam launches can start a destructive monitor')
    parser.add_argument('--disable-fixes', action='store_true', help='Disable the existing SteamVR fixes layer for this compositor experiment only')
    parser.add_argument('--direct-server', action='store_true', help='Launch vrserver under vrenv directly, then X11 compositor; avoid the initial Wayland crash and autostart clients')
    parser.add_argument('--driver-direct', action='store_true', help='Use experimental real-buffer driver-direct backend instead of DisplayRedirect')
    parser.add_argument('--disable-async', action='store_true', help='Disable Linux Vulkan async for this session only (capture diagnostic)')
    parser.add_argument('--renderdoc-layer', type=Path, help='Private RenderDoc implicit-layer directory for the X11 retry only')
    parser.add_argument('--capture-layer', action='store_true', help='Enable the optional pure Zig producer-side readback layer for this compositor only')
    parser.add_argument('--present-audit', action='store_true', help='Enable the capture layer in read-only presentation-path audit mode (no readback); allowed with --real-hmd')
    parser.add_argument('--virtual-display', metavar='VID:PID', help='Claim to be a real direct-mode panel with these decimal EDID identifiers instead of forcing debug mode (requires a matching DRM connector)')
    parser.add_argument('--headless-display', action='store_true', help='Experimental userspace Vulkan display backed by Mesa headless WSI (default 1920x1080@75); implies present audit and virtual1080 profile, no DRM changes')
    parser.add_argument('--headless-size', metavar='WxH', help='With --headless-display, the side-by-side output size (both eyes); --refresh-hz sets its rate')
    parser.add_argument('--media-socket', type=Path, help='With --headless-display, export a three-slot GPU DMA-BUF pool to the native media worker on this Unix socket')
    parser.add_argument('--present-proof', type=int, default=0, metavar='N', help='With --present-audit, copy N presented frames while waiting on the compositor\'s own render semaphores (max 16)')
    parser.add_argument('--present-proof-start', type=int, default=0, help='Skip presents before this count when taking proof frames')
    parser.add_argument('--present-proof-interval', type=int, default=1, help='Present-count spacing between proof frames')
    parser.add_argument('--touch-controllers', action='store_true', help='Present the synthetic controllers as Oculus Touch so applications use their own Touch bindings')
    parser.add_argument('--display-profile', choices=['lab', 'beyond75', 'virtual1080'], default='lab',
                        help='Synthetic display workload; beyond75 matches saved BSB render size/rate without a physical headset')
    parser.add_argument('--refresh-hz', type=int, help='Override synthetic display clock (30..240 Hz)')
    parser.add_argument('--passthrough-key', metavar='RRGGBB', help='Experimental Frame camera profile for this key colour; requires a separate DMA-BUF producer and a compositor with a camera reader')
    parser.add_argument('--fov-tangents', metavar='L,R,U,D', help='Synthetic left-eye frustum as positive tangents (right eye mirrored); a WebXR client bridge prints its headset\'s values as XR_VIEWS')
    parser.add_argument('--ipd', type=float, metavar='METRES', help='Synthetic headset IPD (0.04..0.09 m)')
    parser.add_argument('--seconds', type=float, default=0, help='Run until stopped by default; an explicit positive value limits the session duration')
    args = parser.parse_args()
    if args.media_socket:
        if not args.headless_display or args.present_proof:
            parser.error('--media-socket requires --headless-display and excludes raw proof capture')
        args.media_socket = args.media_socket.resolve()
        if len(os.fsencode(args.media_socket)) >= 108 or not args.media_socket.is_socket():
            parser.error('--media-socket must name an existing Unix socket with a path shorter than 108 bytes')
    if args.headless_display:
        if args.real_hmd or args.driver_direct or args.virtual_display or args.capture_layer:
            parser.error('--headless-display is a separate synthetic display backend')
        if args.display_profile not in ('lab', 'virtual1080'):
            parser.error('--headless-display uses the virtual1080 profile, resized by --headless-size')
        args.display_profile = 'virtual1080'
        args.present_audit = True
    headless_size = (1920, 1080)
    if args.headless_size:
        if not args.headless_display:
            parser.error('--headless-size requires --headless-display')
        try:
            headless_size = tuple(int(n) for n in args.headless_size.lower().split('x'))
        except ValueError:
            headless_size = ()
        if len(headless_size) != 2 or not (64 <= headless_size[0] <= 8192 and 64 <= headless_size[1] <= 8192) or headless_size[0] % 4 or headless_size[1] % 2:
            parser.error('--headless-size must be WxH with W a multiple of 4 and H even, 64..8192')
    if args.real_hmd and (args.display_profile != 'lab' or args.refresh_hz is not None):
        parser.error('Synthetic display profiles/refresh overrides cannot be used with --real-hmd')
    if args.refresh_hz is not None and not 30 <= args.refresh_hz <= 240:
        parser.error('--refresh-hz must be 30..240')
    display_profile = None
    if args.display_profile != 'lab':
        display_profile = json.loads((ROOT / 'utils/vrlab/display-presets' / (args.display_profile + '.json')).read_text())
    if args.refresh_hz is not None:
        display_profile = display_profile or {'name': 'lab', 'driver_petplay': {}}
        display_profile['driver_petplay']['refreshHz'] = args.refresh_hz
    if args.headless_display:
        # The synthetic HMD's panel and render size follow the headless output, one eye per half.
        display_profile['driver_petplay'].update(displayEyeWidth=headless_size[0] // 2, displayEyeHeight=headless_size[1],
                                                 renderWidth=headless_size[0] // 2, renderHeight=headless_size[1])
        args.headless_mode = f'{headless_size[0]}x{headless_size[1]}@{args.refresh_hz or 75}'
    if args.passthrough_key is not None:
        if args.real_hmd:
            parser.error('--passthrough-key describes the synthetic headset')
        try:
            key = int(args.passthrough_key, 16)
        except ValueError:
            key = 0
        if not 0 < key <= 0xffffff or len(args.passthrough_key) != 6:
            parser.error('--passthrough-key needs a nonzero RRGGBB hex colour')
        display_profile = display_profile or {'name': 'lab', 'driver_petplay': {}}
        display_profile['driver_petplay']['passthroughKeyRgb'] = key
        display_profile['driver_petplay']['framePassthrough'] = True
        # Use Frame's DMA-BUF API; the legacy camera queue hits a Linux NOIMPL path.
        # The producer owns passthrough activation after it has registered its buffers.
        display_profile['camera'] = {'enableCamera': True, 'enableConstructRoomView': False,
                                     'roomView': 2, 'roomViewStyle': 4}
    if args.fov_tangents is not None or args.ipd is not None:
        if args.real_hmd:
            parser.error('--fov-tangents/--ipd describe the synthetic headset')
        display_profile = display_profile or {'name': 'lab', 'driver_petplay': {}}
    if args.fov_tangents is not None:
        try:
            tangents = [float(x) for x in args.fov_tangents.split(',')]
        except ValueError:
            tangents = []
        if len(tangents) != 4 or not all(0.1 <= t <= 6 for t in tangents):
            parser.error('--fov-tangents needs four tangents in 0.1..6: left,right,up,down')
        display_profile['driver_petplay'].update(zip(('fovTanLeft', 'fovTanRight', 'fovTanUp', 'fovTanDown'), tangents))
    if args.ipd is not None:
        if not 0.04 <= args.ipd <= 0.09:
            parser.error('--ipd must be 0.04..0.09 m')
        display_profile['driver_petplay']['ipdMeters'] = args.ipd
    # A present audit needs its layer in vrserver's own environment, so it is the one
    # real-HMD mode allowed to start the runtime directly instead of through Steam.
    real_hmd_excluded = (args.driver_direct or args.disable_async or args.disable_fixes or args.capture_layer or args.renderdoc_layer)
    virtual_display = None
    if args.headless_display:
        virtual_display = {'vid': 16908, 'pid': 20560}
    if args.virtual_display:
        if args.real_hmd or args.driver_direct:
            parser.error('--virtual-display replaces the physical headset and the driver-direct backend')
        try:
            vid_text, pid_text = args.virtual_display.split(':')
            virtual_display = {'vid': int(vid_text, 0), 'pid': int(pid_text, 0)}
        except ValueError:
            parser.error('--virtual-display takes VID:PID, for example 16908:20560')
        if not (0 < virtual_display['vid'] <= 0x7fff and 0 < virtual_display['pid'] <= 0xffff):
            parser.error('--virtual-display requires a 15-bit EDID manufacturer and 16-bit product identifier')
    if args.present_proof and not args.present_audit:
        parser.error('--present-proof requires --present-audit')
    if not 0 <= args.present_proof <= 16:
        parser.error('--present-proof must be 0..16')
    if not 0 <= args.present_proof_start <= 1000000 or not 1 <= args.present_proof_interval <= 1000000:
        parser.error('Proof start must be 0..1000000 and interval 1..1000000')
    if args.present_audit:
        if not args.direct_server:
            parser.error('--present-audit must use --direct-server --x11-compositor: steam.sh does not carry the layer environment into vrserver')
    elif args.real_hmd and (args.direct_server or args.x11_compositor):
        real_hmd_excluded = True
    if args.real_hmd and real_hmd_excluded:
        parser.error('--real-hmd uses the normal headset/compositor configuration and excludes synthetic display/capture options')
    if args.action == 'recover':
        restore()
        return
    if args.guard_monitor and (not args.direct_server or args.real_hmd):
        parser.error('--guard-monitor requires a synthetic --direct-server session')
    if not 0 <= args.seconds <= 3600:
        parser.error('--seconds must be 0 (until stopped) or a positive value up to 3600')
    if args.direct_server and not args.x11_compositor:
        parser.error("--direct-server requires --x11-compositor")
    if args.renderdoc_layer and not args.x11_compositor:
        parser.error('Capture options require --x11-compositor')
    if args.renderdoc_layer and not args.renderdoc_layer.resolve().is_dir():
        parser.error('RenderDoc layer directory does not exist')
    if args.capture_layer and args.display_profile != 'lab':
        parser.error('--capture-layer currently requires the lab profile: its image detector assumes 960x960')
    audit_dir = None
    if args.present_audit:
        if args.capture_layer:
            parser.error('--present-audit and --capture-layer are separate modes of the same layer')
        library = ROOT / 'submodules/petplay_ovrdriver/zig-out/lib/libpetplay_capture.so'
        if not library.is_file():
            parser.error('Build zig capture-layer first')
        SESSION.mkdir(parents=True, exist_ok=True, mode=0o700)
        audit_dir = Path(tempfile.mkdtemp(prefix='present-audit-', dir=SESSION))
        manifest = {'file_format_version': '1.1.0', 'layer': {'name': 'VK_LAYER_PETPLAY_capture', 'type': 'GLOBAL', 'library_path': str(library), 'api_version': '1.2.198', 'implementation_version': '1', 'description': 'PetPlay presentation-path audit', 'enable_environment': {'PP_CAPTURE_ENABLE': '1'}, 'disable_environment': {'PP_CAPTURE_DISABLE': '1'}}}
        (audit_dir / 'petplay_capture.json').write_text(json.dumps(manifest))
        if args.present_proof:
            (audit_dir / 'frames').mkdir(mode=0o700)
            atomic_write(SESSION / 'latest-present-proof.json', json.dumps({'directory': str(audit_dir / 'frames')}).encode())
            print(f'Present-boundary proof: {args.present_proof} frame(s) -> {audit_dir / "frames"}', flush=True)
        else:
            print(f'Presentation-path audit layer: {audit_dir} (no capture directory; readback stays disarmed)', flush=True)
    capture_dir = None
    if args.capture_layer:
        if not args.driver_direct or not args.x11_compositor or args.renderdoc_layer:
            parser.error('--capture-layer requires --driver-direct --x11-compositor and excludes RenderDoc')
        library = ROOT / 'submodules/petplay_ovrdriver/zig-out/lib/libpetplay_capture.so'
        if not library.is_file():
            parser.error('Build zig capture-layer first')
        SESSION.mkdir(parents=True, exist_ok=True, mode=0o700)
        capture_dir = Path(tempfile.mkdtemp(prefix='native-capture-', dir=SESSION))
        (capture_dir / 'images').mkdir(mode=0o700)
        manifest = {'file_format_version': '1.1.0', 'layer': {'name': 'VK_LAYER_PETPLAY_capture', 'type': 'GLOBAL', 'library_path': str(library), 'api_version': '1.2.198', 'implementation_version': '1', 'description': 'Request-driven PetPlay producer-image diagnostic', 'enable_environment': {'PP_CAPTURE_ENABLE': '1'}, 'disable_environment': {'PP_CAPTURE_DISABLE': '1'}}}
        (capture_dir / 'petplay_capture.json').write_text(json.dumps(manifest))
        atomic_write(SESSION / 'latest-native-capture.json', json.dumps({'directory': str(capture_dir / 'images')}).encode())
        print(f'Native diagnostic capture directory: {capture_dir / "images"}', flush=True)
    env = desktop_env()
    if args.media_socket:
        env['PP_MEDIA_SOCKET'] = str(args.media_socket)
    else:
        env.pop('PP_MEDIA_SOCKET', None)
    if audit_dir:
        if args.headless_display:
            env['PP_HEADLESS_DISPLAY'] = '1'
            env['PP_HEADLESS_MODE'] = args.headless_mode
        # No PP_CAPTURE_DIRECTORY: the layer's readback path stays unarmed and it only
        # records swapchain/present structure to the compositor log.
        env['PP_CAPTURE_ENABLE'] = '1'
        if args.present_proof:
            # PP_CAPTURE_DIRECTORY only enables file output; the request-driven readback
            # path still needs its own 'request' file, which nothing writes here.
            env['PP_CAPTURE_DIRECTORY'] = str(audit_dir / 'frames')
            env['PP_PRESENT_PROOF_FRAMES'] = str(args.present_proof)
            env['PP_PRESENT_PROOF_START'] = str(args.present_proof_start)
            env['PP_PRESENT_PROOF_INTERVAL'] = str(args.present_proof_interval)
        existing = env.get('VK_ADD_IMPLICIT_LAYER_PATH', '')
        env['VK_ADD_IMPLICIT_LAYER_PATH'] = str(audit_dir) + (':' + existing if existing else '')
        existing = env.get('VK_LOADER_LAYERS_ENABLE', '')
        env['VK_LOADER_LAYERS_ENABLE'] = existing + (',' if existing else '') + 'VK_LAYER_PETPLAY_capture'
    signal.signal(signal.SIGTERM, interrupted)
    if running() or BACKUP.exists():
        raise RuntimeError("SteamVR must be off and pending recovery resolved before run")
    watcher = RuntimeLogWatch([STEAM / 'logs' / name for name in
                               ('vrcompositor.txt', 'vrcompositor-linux.txt')])
    prepare(args.direct_server, args.disable_async, args.driver_direct, args.real_hmd, args.touch_controllers, display_profile, virtual_display)
    try:
        print(f'{"Real-HMD / synthetic-controller" if args.real_hmd else "Synthetic-only"} session prepared; recovery: {BACKUP}', flush=True)
        with (SESSION / 'launch.log').open('wb') as log:
            if args.direct_server:
                env.pop('WAYLAND_DISPLAY', None)
                env.pop('GAMESCOPE_WAYLAND_DISPLAY', None)
                runtime = STEAM / 'steamapps/common/SteamVR'
                subprocess.Popen([str(runtime / 'bin/vrenv.sh'), str(runtime / 'bin/linux64/vrserver')],
                                 env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            else:
                subprocess.run([str(STEAM / 'steam.sh'), '-applaunch', '250820'],
                               env=env, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=20)
        print('SteamVR launch requested; ' + (f'test window {args.seconds:g}s' if args.seconds else 'running until stopped'), flush=True)
        deadline = time.monotonic() + args.seconds if args.seconds else None
        startup_deadline = time.monotonic() + 15
        observed = False
        compositor_attempted = False
        retry_at = time.monotonic() + 3
        while deadline is None or time.monotonic() < deadline:
            watcher.check()
            observed = observed or bool(pids('vrserver'))
            if not observed and time.monotonic() > startup_deadline:
                raise RuntimeError('SteamVR did not start within 15 seconds')
            if args.x11_compositor and observed and not compositor_attempted and time.monotonic() > retry_at and not pids('vrcompositor'):
                compositor_attempted = True
                x11_env = dict(env)
                x11_env.pop('WAYLAND_DISPLAY', None)
                x11_env.pop('GAMESCOPE_WAYLAND_DISPLAY', None)
                if args.disable_fixes:
                    x11_env['DISABLE_STEAMVR_LINUX_FIXES'] = '1'
                if capture_dir:
                    x11_env['PP_CAPTURE_ENABLE'] = '1'
                    x11_env['PP_CAPTURE_DIRECTORY'] = str(capture_dir / 'images')
                    existing = x11_env.get('VK_ADD_IMPLICIT_LAYER_PATH', '')
                    x11_env['VK_ADD_IMPLICIT_LAYER_PATH'] = str(capture_dir) + (':' + existing if existing else '')
                    existing = x11_env.get('VK_LOADER_LAYERS_ENABLE', '')
                    x11_env['VK_LOADER_LAYERS_ENABLE'] = existing + (',' if existing else '') + 'VK_LAYER_PETPLAY_capture'
                if args.renderdoc_layer:
                    layer = args.renderdoc_layer.resolve()
                    if not layer.is_dir():
                        raise RuntimeError('RenderDoc layer directory does not exist')
                    x11_env['ENABLE_VULKAN_RENDERDOC_CAPTURE'] = '1'
                    existing = x11_env.get('VK_ADD_IMPLICIT_LAYER_PATH', '')
                    x11_env['VK_ADD_IMPLICIT_LAYER_PATH'] = str(layer) + (':' + existing if existing else '')
                    existing = x11_env.get('VK_LOADER_LAYERS_ENABLE', '')
                    x11_env['VK_LOADER_LAYERS_ENABLE'] = existing + (',' if existing else '') + 'VK_LAYER_RENDERDOC_Capture'
                    x11_env['RENDERDOC_CAPFILE'] = str(SESSION / 'compositor-capture')
                    x11_env['STEAMVR_DISABLE_THREAD_WATCHDOGS'] = '1'
                with (SESSION / 'x11-compositor-launch.log').open('wb') as log:
                    subprocess.Popen([str(STEAM / 'steamapps/common/SteamVR/bin/linux64/vrcompositor-launcher.sh')],
                                     env=x11_env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
                print('Launched X11 compositor' if args.direct_server else 'Retried compositor using X11 fallback', flush=True)
                if args.guard_monitor:
                    # A later vrmonitor://driverinstalled launch otherwise runs
                    # TerminateZombieProcesses(), killing this live direct-launched runtime.
                    # Claim the monitor first with the existing local launcher's safe flag.
                    with (SESSION / 'guard-monitor-launch.log').open('wb') as log:
                        subprocess.Popen([str(runtime / 'bin/vrenv.sh'),
                                          str(runtime / 'bin/linux64/vrmonitor'), '-nokillprocess'],
                                         env=env, stdout=log, stderr=subprocess.STDOUT,
                                         start_new_session=True)
                    print('Launched guarded monitor (-nokillprocess)', flush=True)
            time.sleep(.2)
    finally:
        if BACKUP.exists():
            # A second Ctrl-C must not interrupt settings restoration halfway through.
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            signal.signal(signal.SIGINT, signal.SIG_IGN)
            stop()
            try:
                capture = SESSION / time.strftime('%Y%m%d-%H%M%S')
                capture.mkdir(exist_ok=True)
                for name in ('vrserver.txt', 'vrcompositor.txt', 'vrcompositor-linux.txt'):
                    log = STEAM / 'logs' / name
                    if log.exists():
                        (capture / name).write_bytes(log.read_bytes())
            finally:
                # Capture archival failure (e.g. full disk) must not prevent restoration.
                restore()


if __name__ == '__main__':
    main()
