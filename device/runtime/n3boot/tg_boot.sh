#!/system/bin/sh
# tinkerglass N3 boot launcher (flat /vendor file). Started once per boot by /vendor/b.so inside
# dji_sys (u:r:dji_services:s0); see docs/t1-enforcing.md. Reads the preload list from
# /data/tinkerglass/current/flat.index, stops the stock UI and starts dji_glasses with the flat
# /vendor preloads. Kill switch: touch /data/local/tmp/tg/DISABLED (b.so then does nothing).
# If the modded UI dies and nothing replaced it, the stock UI is started again.
S=/data/local/tmp/tg
RUN=/data/tinkerglass/run
STATE=/data/tinkerglass/state
MODE=${1:-boot}
LOG=$S/boot.log
log() { echo "[boot $(date +%T)] $1" >> $LOG 2>/dev/null; }
LOG_MAX=65536       # /data is flash: the boot log must not grow without bound
size() { n=$(wc -c 2>/dev/null < $1); echo ${n:-0}; }
mkdir -p $S 2>/dev/null
[ ! -f $LOG ] || [ $(size $LOG) -le $LOG_MAX ] || { tail -n 200 $LOG > $LOG.tmp && mv -f $LOG.tmp $LOG; }
log "start ctx=$(cat /proc/self/attr/current 2>/dev/null)"
[ "$(cat /sys/devices/platform/soc/soc:bootmode/bootmode 2>/dev/null)" = "1" ] && { log "charger mode, skip"; exit 0; }
[ -f $S/DISABLED ] && { log "DISABLED, stay stock"; exit 0; }
[ "$MODE" = boot ] && [ -f $S/BOOT_OFF ] && { log "start at power-on is off, stay stock"; exit 0; }

# One launcher at a time. The blackbox RCE executes each command twice (DUML retransmit)
# and service retries can resend it; without this lock two launchers wait for the stock
# UI together and both start dji_glasses.
# The lock and ui.pid name the boot they were taken in: after a power cut their pids may be
# other programs' by now, and the host uses the lock as proof that a launcher is running.
LOCK=$S/launch.lock
BOOT_ID=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)
own_lock() { echo "$BOOT_ID" > "$LOCK/boot"; echo $$ > "$LOCK/pid"; }
take_lock() {
    mkdir -p $S 2>/dev/null
    was=$(cat "$LOCK/boot" 2>/dev/null)
    if [ -n "$was" ] && [ "$was" != "$BOOT_ID" ]; then rm -rf "$LOCK"; rm -f $S/ui.pid; fi
    if mkdir "$LOCK" 2>/dev/null; then own_lock; return 0; fi
    lp=$(cat "$LOCK/pid" 2>/dev/null)
    if [ -z "$lp" ]; then sleep 1; lp=$(cat "$LOCK/pid" 2>/dev/null); fi
    if [ -n "$lp" ] && kill -0 "$lp" 2>/dev/null; then return 1; fi
    rm -rf "$LOCK" 2>/dev/null
    if mkdir "$LOCK" 2>/dev/null; then own_lock; return 0; fi
    return 1
}
take_lock || { log "another launcher holds $LOCK, exit"; exit 0; }
trap 'rm -rf "$LOCK" 2>/dev/null' 0

INDEX=/data/tinkerglass/current/flat.index
[ -f "$INDEX" ] || { log "no flat.index, stay stock"; exit 0; }
# ui.pid outlives a restart of the goggles, and the stock UI often gets the same pid then
[ "$(cat $S/ui.boot 2>/dev/null)" = "$BOOT_ID" ] || rm -f $S/ui.pid
if [ -f $S/ui.pid ] && kill -0 "$(cat $S/ui.pid 2>/dev/null)" 2>/dev/null; then
    log "modded UI already running (pid $(cat $S/ui.pid))"
    exit 0
fi
rm -f $S/stop

# Wait for the stock UI so DJI finishes its own start-up first.
n=0
while [ $n -lt 60 ] && ! pidof dji_glasses >/dev/null; do sleep 1; n=$((n + 1)); done
pidof dji_glasses >/dev/null || { log "no stock dji_glasses after 60s, abort"; exit 0; }
sleep 3
[ -f $S/DISABLED ] && { log "DISABLED, stay stock"; exit 0; }
[ "$MODE" = boot ] && [ -f $S/BOOT_OFF ] && { log "start at power-on is off, stay stock"; exit 0; }

P=""
N=0
# The UI's console apps are double-forked and survive its death; an orphaned one keeps its popup
# surface and the next session inherits it frozen. Kill everything running from the flat /vendor/tg_*
# files (tg-usbd and tgd outlive sessions), SIGTERM with a short bound, then SIGKILL for survivors.
reap_console_apps() {
    pids=""
    # one ls for all of them: a readlink for each process took about 5 s on the goggles
    for p in $(ls -l /proc/[0-9]*/exe 2>/dev/null | sed -n 's|^.* /proc/\([0-9]*\)/exe -> /vendor/\(tg_[^ ]*\).*$|\1:\2|p'); do
        case "${p#*:}" in tg_tg_usbd|tg_tgd) continue ;; esac
        kill ${p%%:*} 2>/dev/null
        pids="$pids ${p%%:*}"
        log "reaped ${p#*:} (${p%%:*})"
    done
    [ -z "$pids" ] && return 0
    # wait up to 5 s for them to leave by themselves (a DVR clip may still be muxing), then SIGKILL
    n=0
    while [ $n -lt 20 ]; do
        alive=""
        for pid in $pids; do kill -0 $pid 2>/dev/null && alive="$alive $pid"; done
        [ -z "$alive" ] && break
        sleep 0.25
        n=$((n + 1))
    done
    for pid in $pids; do
        kill -0 $pid 2>/dev/null || continue
        kill -9 $pid 2>/dev/null
        log "pid $pid ignored SIGTERM; killed it"
    done
    return 0
}
while read -r tag dest src; do
    case "$tag" in
        preload)
            if [ -f "$dest" ]; then
                P="${P:+$P:}$dest"
                [ "$dest" = "/vendor/tg_loader.so" ] || N=$((N + 1))
            fi
            ;;
    esac
done < "$INDEX"
[ -n "$P" ] || { log "no preloads in flat.index, stay stock"; exit 0; }
log "preloads ($N modules): $P"

export ANDROID_ROOT=/system ANDROID_DATA=/data ANDROID_STORAGE=/storage ANDROID_ASSETS=/system/app
export EXTERNAL_STORAGE=/sdcard ASEC_MOUNTPOINT=/mnt/asec DOWNLOAD_CACHE=/data/cache ANDROID_BOOTLOGO=1
setprop dji.glasses_service 0
for i in 1 2 3 4 5 6 7 8 9 10; do pidof dji_glasses >/dev/null || break; pkill -x dji_glasses; sleep 0.5; done
for i in 1 2 3 4; do pidof dji_glasses >/dev/null || break; pkill -9 -x dji_glasses; sleep 0.5; done
# tgd is not running on the flat backend: clear stale requests from an earlier UI, and let the
# in-UI settings console talk to this launcher through run/stop.req and run/power.req.
rm -f $RUN/stop.req $RUN/power.req $RUN/reload.req $STATE/disabled 2>/dev/null
LD_PRELOAD="$P" TG_EXPECT=$N TG_CURRENT_DIR=/data/tinkerglass/current \
    /system/bin/dji_glasses -g -f > $S/ui.log 2>&1 < /dev/null &
UI=$!
echo "$BOOT_ID" > $S/ui.boot
echo $UI > $S/ui.pid
log "modded UI pid=$UI"
stop_why=""
while kill -0 $UI 2>/dev/null; do
    if [ -f $S/stop ]; then
        log "stop requested"
        rm -f $S/stop
        stop_why=stop
        break
    fi
    if [ -f $RUN/stop.req ]; then
        rm -f $RUN/stop.req
        if [ -f $STATE/disabled ]; then
            touch $S/DISABLED
            rm -f $STATE/disabled
            log "turned off permanently from settings"
        else
            log "stop requested from settings"
        fi
        stop_why=stop
        break
    fi
    if [ -f $RUN/power.req ]; then
        p=$(cat $RUN/power.req 2>/dev/null)
        rm -f $RUN/power.req
        case "$p" in
            reboot|off)
                log "power requested: $p"
                stop_why=$p
                break
                ;;
            *) log "ignoring invalid power request: $p" ;;
        esac
    fi
    sleep 1
done
if [ -n "$stop_why" ]; then
    kill $UI 2>/dev/null
    sleep 1
    kill -9 $UI 2>/dev/null
fi
wait $UI 2>/dev/null
log "modded UI exited rc=$?"
rm -f $S/ui.pid
reap_console_apps
if [ "$stop_why" = reboot ] || [ "$stop_why" = off ]; then
    log "power: $stop_why"
    /vendor/tg_tgd power-now "$stop_why"
    prc=$?
    log "power-now rc=$prc"
    [ $prc -eq 0 ] && { sleep 5; exit 0; }
    log "power action failed, restoring stock"
fi
sleep 3
if ! pidof dji_glasses >/dev/null; then
    log "no UI running, restoring stock"
    setprop dji.glasses_service 1
fi
exit 0
