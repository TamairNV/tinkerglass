#!/system/bin/sh
# tinkerglass N3 launcher (flat /vendor file), in dji_services' domain. Reads the preload list from
# /data/tinkerglass/current/flat.index, stops the stock UI and starts dji_glasses with the flat
# /vendor preloads. If the modded UI dies and nothing replaced it, the stock UI is started again.
#   tg_boot.sh start   a host starts the mods (host/core/src/flatsession.ts)
#   tg_boot.sh         the boot hook, started by the rc service /vendor/tg_boot.rc through
#                      /vendor/tg_bootstrap.so once per boot: only when start at power-on is on
#   tg_boot.sh arm     plant the /cache/upgrade_test saved command for the next boot
#   tg_boot.sh disarm  remove it again (a saved command that is not ours is left alone)
# While the modded UI runs, this launcher is the session: it holds $RUN/session.lock as tgd's
# session does on the Goggles 3, so the Settings mod, the link and `tgd power` see one, and it
# answers $RUN/power.req (reboot/off) through `tgd power-now` and $RUN/stop.req like $S/stop.
# The trigger is the same pair of files tgd plants on the Goggles 3: the stock upgrade_test
# reader consumes them on every boot, so boot mode plants the next pair before any early exit.
# State in $S, written by the hosts and here:
#   BOOT       start at power-on is on          DISABLED   the kill switch: no start at all
#   attempts   boot starts in a row that did not run HEALTH_S seconds without trouble; at
#              ATTEMPTS_MAX the boot start pauses until a host turns it on again
#   last_boot  what the last boot start did, as tgd writes it (host/core/src/bootstart.ts)
# In $STATE, as on the Goggles 3: build, the firmware the hosts installed on; last_crash, what died and
# which mod it was most likely, until a start stays healthy.
# The build fills in the limits and the firmware's identity from contract/device.json (n3BootScript in
# host/cli/src/build.ts).
S=/data/local/tmp/tg
LOG=$S/boot.log
RUN=/data/tinkerglass/run
STATE=/data/tinkerglass/state
HEALTH=$RUN/health
INDEX=/data/tinkerglass/current/flat.index
BUILD="@build_id@"
LOG_MAX=65536       # /data is flash: neither log grows beyond this
ATTEMPTS_MAX=@boot_attempts_max@
HEALTH_S=@health_check_s@
CACHE=@cache_dir@
TAG=$CACHE/@cache_tag@
BLOCK=$CACHE/@cache_block@
CACHE_TAG_KEY=@cache_tag_key@
BOOT_RC=@boot_rc@
TRIGGER_PROP=@trigger_property@
PAYLOAD_MARKER=@payload_marker@
PAYLOAD=@payload@
BLOCK_MAX=@boot_block_max@
TGD=@tgd@
MODE=${1:-boot}
PATH=$PATH:/system/bin:/system/xbin:/vendor/bin
log() { echo "[boot $(date +%T)] $1" >> $LOG 2>/dev/null; }
put() { echo "$2" > $S/$1.tmp && sync && mv -f $S/$1.tmp $S/$1; }
last_boot() { [ $MODE = boot ] && put last_boot "$(date -u +%Y-%m-%dT%H:%M:%SZ) $1"; log "$1"; }
size() { n=$(wc -c 2>/dev/null < $1); echo ${n:-0}; }

# Value of our tag in the stock tag file, or 1 when absent/unreadable.
tag_value() {
    [ -r "$TAG" ] || return 1
    want="upgrade_tag:$CACHE_TAG_KEY"
    nxt=0
    while IFS= read -r tl || [ -n "$tl" ]; do
        if [ "$nxt" = 1 ]; then
            nxt=0
            case "$tl" in value:*) echo "${tl#value:}"; return 0 ;; esac
        fi
        [ "$tl" = "$want" ] && nxt=1
    done < "$TAG"
    return 1
}
hexval() {
    hv_in=$1
    case "$hv_in" in 0x*|0X*) hv_in=${hv_in#0x}; hv_in=${hv_in#0X} ;; esac
    [ -n "$hv_in" ] || return 1
    hv_acc=0
    while [ -n "$hv_in" ]; do
        hv_ch=${hv_in%"${hv_in#?}"}; hv_in=${hv_in#?}
        case "$hv_ch" in
            [0-9]) hv_d=$hv_ch ;;
            a|A) hv_d=10 ;; b|B) hv_d=11 ;; c|C) hv_d=12 ;; d|D) hv_d=13 ;; e|E) hv_d=14 ;; f|F) hv_d=15 ;;
            *) return 1 ;;
        esac
        hv_acc=$((hv_acc * 16 + hv_d))
    done
    echo "$hv_acc"
}
trigger_present() {
    [ -f "$BLOCK" ] && [ -r "$BLOCK" ] && [ -r "$TAG" ] || return 1
    [ "$(size "$BLOCK")" = "${#PAYLOAD}" ] || return 1
    [ "$(cat "$BLOCK" 2>/dev/null)" = "$PAYLOAD" ] || return 1
    tv=$(tag_value) || return 1
    hv=$(hexval "$tv") || return 1
    [ "$hv" = "${#PAYLOAD}" ]
}
# A saved command that the stock reader would run on the next boot and that is not ours
# (or an older one of ours naming our rc/property); never overwritten or removed.
trigger_foreign() {
    [ -e "$BLOCK" ] || return 1
    [ -f "$BLOCK" ] || return 0
    if [ -r "$BLOCK" ] && [ "$(cat "$BLOCK" 2>/dev/null)" = "$PAYLOAD" ]; then return 1; fi
    if [ -e "$TAG" ] && [ ! -r "$TAG" ]; then return 0; fi
    tv=$(tag_value) || return 1
    hv=$(hexval "$tv") || return 1
    [ "$hv" -gt 0 ] && [ "$hv" -lt "$BLOCK_MAX" ] || return 1
    bsz=$(size "$BLOCK")
    [ -n "$bsz" ] && [ "$bsz" -ge "$hv" ] || return 1
    blkhead=$(head -c "$hv" "$BLOCK" 2>/dev/null)
    case "$blkhead" in *"$PAYLOAD_MARKER"*) ;; *) return 1 ;; esac
    case "$blkhead" in *"$BOOT_RC"*|*"$TRIGGER_PROP"*) return 1 ;; esac
    return 0
}
trigger_plant() {
    TRIGGER_ERR=""
    case "$PAYLOAD" in *'
'*) TRIGGER_ERR="boot payload has a newline"; return 1 ;; esac
    ( umask 077; mkdir -p "$CACHE" ) 2>/dev/null || { TRIGGER_ERR="cannot create $CACHE"; return 1; }
    if trigger_foreign; then
        TRIGGER_ERR="DJI has a saved command pending in $CACHE; not planting, the next boot belongs to it (power-cycle once, then arm again)"
        return 1
    fi
    if [ -e "$TAG" ] && [ ! -r "$TAG" ]; then TRIGGER_ERR="cannot read $TAG"; return 1; fi
    tmpb="$BLOCK.tmp.$$"; tmpt="$TAG.tmp.$$"
    if ! ( umask 077; printf '%s' "$PAYLOAD" > "$tmpb" ); then rm -f "$tmpb"; TRIGGER_ERR="cannot write $BLOCK"; return 1; fi
    sync; if ! mv -f "$tmpb" "$BLOCK"; then rm -f "$tmpb"; TRIGGER_ERR="cannot install $BLOCK"; return 1; fi
    if ! ( umask 077; : > "$tmpt" ); then rm -f "$tmpt"; TRIGGER_ERR="cannot write $TAG"; return 1; fi
    if [ -f "$TAG" ]; then
        skip=0
        while IFS= read -r tl || [ -n "$tl" ]; do
            if [ "$skip" = 1 ]; then
                skip=0
                case "$tl" in value:*) continue ;; esac
            fi
            if [ "$tl" = "upgrade_tag:$CACHE_TAG_KEY" ]; then skip=1; continue; fi
            printf '%s\n' "$tl" >> "$tmpt" || { rm -f "$tmpt"; TRIGGER_ERR="cannot write $TAG"; return 1; }
        done < "$TAG"
    fi
    printf 'upgrade_tag:%s\nvalue:0x%x\n' "$CACHE_TAG_KEY" "${#PAYLOAD}" >> "$tmpt" || { rm -f "$tmpt"; TRIGGER_ERR="cannot write $TAG"; return 1; }
    chmod 600 "$tmpt" 2>/dev/null
    sync
    if ! mv -f "$tmpt" "$TAG"; then rm -f "$tmpt"; TRIGGER_ERR="cannot install $TAG"; return 1; fi
    sync
    if ! trigger_present; then
        TRIGGER_ERR="boot trigger did not read back as written"
        trigger_remove
        return 1
    fi
    return 0
}
trigger_remove() {
    if [ ! -e "$BLOCK" ] && [ ! -e "$TAG" ]; then return 0; fi
    if trigger_foreign; then
        log "a saved command that is not ours is pending in $CACHE; left alone"
        return 0
    fi
    rc=0
    if [ -f "$TAG" ]; then
        if [ -r "$TAG" ]; then
            tmpt="$TAG.tmp.$$"
            if ( umask 077; : > "$tmpt" ); then
                skip=0; had=0
                while IFS= read -r tl || [ -n "$tl" ]; do
                    if [ "$skip" = 1 ]; then
                        skip=0
                        case "$tl" in value:*) had=1; continue ;; esac
                    fi
                    if [ "$tl" = "upgrade_tag:$CACHE_TAG_KEY" ]; then skip=1; had=1; continue; fi
                    printf '%s\n' "$tl" >> "$tmpt" || rc=1
                done < "$TAG"
                if [ "$had" = 1 ]; then
                    chmod 600 "$tmpt" 2>/dev/null; sync
                    mv -f "$tmpt" "$TAG" || rc=1
                else rm -f "$tmpt"; fi
            else rc=1; fi
        else rc=1; fi
    fi
    if [ -e "$BLOCK" ]; then rm -f "$BLOCK" || rc=1; fi
    sync
    return $rc
}

mkdir -p $S 2>/dev/null
[ ! -f $LOG ] || [ $(size $LOG) -le $LOG_MAX ] || { tail -n 200 $LOG > $LOG.tmp && mv -f $LOG.tmp $LOG; }
log "$MODE ctx=$(cat /proc/self/attr/current 2>/dev/null)"
if [ "$MODE" = arm ]; then
    if trigger_plant; then put trigger.result ok; exit 0
    else put trigger.result "error: $TRIGGER_ERR"; log "arm failed: $TRIGGER_ERR"; exit 1; fi
fi
if [ "$MODE" = disarm ]; then
    if trigger_remove; then put trigger.result ok; exit 0
    else put trigger.result "error: could not remove the boot trigger"; log "disarm failed"; exit 1; fi
fi

TRIED=0
if [ $MODE = boot ]; then
    if [ "$(cat /sys/devices/platform/soc/soc:bootmode/bootmode 2>/dev/null)" = "1" ]; then
        if [ -f $S/BOOT ] && [ ! -f $S/DISABLED ]; then
            trigger_plant || log "could not plant the next boot trigger: $TRIGGER_ERR"
        else trigger_remove; fi
        log "charger mode, skip"; exit 0
    fi
    if [ -f $S/DISABLED ]; then
        [ -f $S/BOOT ] && { trigger_plant || log "could not plant the next boot trigger: $TRIGGER_ERR"; } || trigger_remove
        log "DISABLED, stay stock"; exit 0
    fi
    [ -f $S/BOOT ] || { trigger_remove; log "start at power-on is off, stay stock"; exit 0; }
    if [ "$(cat $STATE/build 2>/dev/null)" != "$BUILD" ]; then
        rm -f $S/BOOT       # until a host installs on this firmware
        trigger_remove
        last_boot "skipped: firmware build changed since install"
        exit 0
    fi
    if [ -e $S/attempts ]; then
        TRIED=$(cat $S/attempts 2>/dev/null)
        case "$TRIED" in ''|*[!0-9]*) TRIED=$ATTEMPTS_MAX ;; esac   # unreadable: paused, not started
    fi
    [ "$TRIED" -lt $ATTEMPTS_MAX ] || { trigger_remove; last_boot "paused: $TRIED failed starts"; exit 0; }
    trigger_plant || log "could not plant the next boot trigger: $TRIGGER_ERR"
fi

# One launcher at a time. The blackbox RCE executes each command twice (DUML retransmit)
# and service retries can resend it; without this lock two launchers wait for the stock
# UI together and both start dji_glasses.
# The lock is held until the stock UI is back, and names the boot it was taken in: after a power cut
# the lock and ui.pid stay behind, and their pids may be other programs' by now. The hosts read it.
LOCK=$S/launch.lock
BOOT_ID=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)
own_lock() { echo "$BOOT_ID" > "$LOCK/boot"; echo $$ > "$LOCK/pid"; }
# Taking over a lock that is over (an earlier boot's, a dead launcher's) is done by one launcher at a
# time, and the lock is looked at again inside: otherwise a second launcher that saw the same old lock
# removes the new one the first just took, and both start the UI. flock on fd 8 as for the session
# lock below (mksh keeps what exec opened from commands); without flock, as before.
guard_on() { command -v flock >/dev/null 2>&1 && exec 7> $S/launch.guard && flock -x 8 8>&7; }
take_over() {
    was=$(cat "$LOCK/boot" 2>/dev/null)
    if [ -n "$was" ] && [ "$was" != "$BOOT_ID" ]; then
        rm -rf "$LOCK" $S/ui.pid 2>/dev/null
    else
        lp=$(cat "$LOCK/pid" 2>/dev/null)
        if [ -z "$lp" ]; then sleep 1; lp=$(cat "$LOCK/pid" 2>/dev/null); fi
        if [ -n "$lp" ] && kill -0 "$lp" 2>/dev/null; then return 1; fi
        rm -rf "$LOCK" 2>/dev/null
    fi
    mkdir "$LOCK" 2>/dev/null && own_lock
}
take_lock() {
    if mkdir "$LOCK" 2>/dev/null; then own_lock; return 0; fi
    guard_on || log "no launch guard (flock): taking over an old lock unguarded"
    take_over; took=$?
    exec 7>&- 2>/dev/null
    return $took
}
take_lock || { log "another launcher holds $LOCK, exit"; exit 0; }
# only our own lock: one taken over by another launcher is theirs
trap '[ "$(cat "$LOCK/pid" 2>/dev/null)" != $$ ] || rm -rf "$LOCK" 2>/dev/null' 0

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
[ $MODE != boot ] || [ -f $S/BOOT ] || { log "start at power-on was turned off, stay stock"; exit 0; }

P=""
N=0
# The UI's console apps are double-forked and survive its death; an orphaned one
# keeps its popup surface and the next session inherits it frozen. tgd's stop_apps
# does this for the versioned backend by exe path: kill everything running from the
# flat /vendor/tg_* files (but not tg-usbd, which outlives sessions), SIGTERM with
# a short bound, then SIGKILL for the survivors.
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
    sleep 1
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
# counted before anything of ours runs: a hang or a power cut from here on is a failed start
[ $MODE != boot ] || put attempts $((TRIED + 1)) || { log "cannot count this start, stay stock"; exit 0; }
[ $MODE != boot ] || echo 1 > "$LOCK/checking"      # for the hosts: that count has no verdict yet
setprop dji.glasses_service 0
for i in 1 2 3 4 5 6 7 8 9 10; do pidof dji_glasses >/dev/null || break; pkill -x dji_glasses; sleep 0.5; done
for i in 1 2 3 4; do pidof dji_glasses >/dev/null || break; pkill -9 -x dji_glasses; sleep 0.5; done
rm -f $HEALTH $RUN/breadcrumb $RUN/crash $RUN/power.req $RUN/stop.req   # requests were for the last session
# the UI prints its frame rates on stdout for as long as it runs; what matters comes on stderr
: > $S/ui.log
LD_PRELOAD="$P" TG_EXPECT=$N TG_CURRENT_DIR=/data/tinkerglass/current \
    /system/bin/dji_glasses -g -f > /dev/null 2>> $S/ui.log < /dev/null &
UI=$!
echo "$BOOT_ID" > $S/ui.boot
echo $UI > $S/ui.pid
log "modded UI pid=$UI"
# the loader's report for this UI: every module loaded
healthy() {
    h=" $(tail -n 1 $HEALTH 2>/dev/null) "
    case "$h" in *" pid=$UI "*) ;; *) return 1 ;; esac
    l=${h#* loaded=}; e=${h#* expected=}
    [ -n "${l%% *}" ] && [ "${l%% *}" = "${e%% *}" ]
}
# The most likely culprit, as tgd names it: the module being initialised, else the library of the crash
record_crash() {
    lib="" detail="" who=unknown
    bc=$(cat $RUN/breadcrumb 2>/dev/null)
    cr=$(head -n 1 $RUN/crash 2>/dev/null)
    case "$bc" in
        "init "*) lib=${bc#init }; detail="died during init of $lib" ;;
        *) [ -z "$cr" ] || { lib=${cr#* lib=}; detail=$cr; } ;;
    esac
    [ ! -f "$INDEX" ] || while read -r tag dest src; do
        [ "$tag" = preload ] && [ "$dest" = "$lib" ] || continue
        case "$src" in
            mods/*) who=${src#mods/}; who=${who%%/*} ;;
            core/*) who=${src#core/}; who=core.${who%.so} ;;
            *) who=loader ;;
        esac
    done < "$INDEX"
    line="dji_glasses $1; suspect=$who${detail:+; $detail}"
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $line" > $STATE/last_crash.tmp && mv -f $STATE/last_crash.tmp $STATE/last_crash
    log "$line"
}
# The session lock, held until the loop ends; dji_glasses was started before it, so it does not keep
# it open. The goggles' shell (mksh) keeps what exec opened from its commands: flock gets a copy, and
# the lock stays with ours. Without flock the power and stop requests of the mods are not taken (logged).
if command -v flock >/dev/null 2>&1 && [ -w $RUN ] && exec 9> $RUN/session.lock && flock -x -n 8 8>&9; then :
else log "no session lock (flock): reboot and switch-off from the mods are not available"; fi
# reboot|off from $RUN/power.req, "" when there is none or it is not valid; the file goes either way
power_request() {
    [ -f $RUN/power.req ] || return 0
    pr=$(cat $RUN/power.req 2>/dev/null); rm -f $RUN/power.req
    case "$pr" in reboot|off) echo "$pr" ;; *) log "ignoring invalid power request" ;; esac
}
t=0
STOPPED=0
POWER=""
WHY=""
CHECKED=0   # the health check was made
DONE=0      # this boot start needs no verdict any more
[ $MODE = boot ] || DONE=1
while kill -0 $UI 2>/dev/null; do
    POWER=$(power_request)
    if [ -n "$POWER" ]; then
        log "power $POWER requested"
        [ $DONE = 1 ] || { put attempts $TRIED; last_boot "ok, $POWER after $t s"; rm -f "$LOCK/checking"; DONE=1; }
        # as tgd does: our apps go, the UI stays and takes the shutdown like the stock one
        reap_console_apps
        if $TGD power-now $POWER >> $LOG 2>&1; then
            STOPPED=1
            log "power $POWER taken"
            break
        fi
        log "power $POWER refused, stopping the mods instead"
        POWER=""
        touch $S/stop
    fi
    [ ! -f $RUN/stop.req ] || { rm -f $RUN/stop.req; touch $S/stop; }
    if [ -f $S/stop ]; then
        log "stop requested"
        STOPPED=1
        # a host's stop is no failure of the mods
        [ $DONE = 1 ] || { put attempts $TRIED; last_boot "ok, stopped after $t s"; rm -f "$LOCK/checking"; DONE=1; }
        kill $UI 2>/dev/null
        sleep 1
        kill -9 $UI 2>/dev/null
        rm -f $S/stop
        reap_console_apps
        break
    fi
    if [ $CHECKED = 0 ] && [ $t -ge $HEALTH_S ]; then
        if healthy; then
            CHECKED=1
            rm -f $STATE/last_crash
            [ $DONE = 1 ] || { put attempts 0; last_boot "ok"; rm -f "$LOCK/checking"; DONE=1; }
        elif [ $t -ge $((HEALTH_S + 10)) ]; then
            CHECKED=1       # a host's start: the host decides
            if [ $DONE = 0 ]; then
                WHY="not healthy after $t s"
                log "$WHY, back to the stock UI"
                kill -9 $UI 2>/dev/null
                break
            fi
        fi
    fi
    [ $((t % 60)) != 0 ] || [ $(size $S/ui.log) -le $LOG_MAX ] || : > $S/ui.log
    sleep 1
    t=$((t + 1))
done
exec 9>&- 2>/dev/null
# the goggles are going down: init ends the UI, nothing to bring back
[ $STOPPED = 0 ] || [ -z "$POWER" ] || exit 0
wait $UI 2>/dev/null
RC=$?
log "modded UI exited rc=$RC"
[ -n "$WHY" ] || { [ $RC -gt 128 ] && WHY="killed by signal $((RC - 128))" || WHY="exited with $RC"; }
if [ $DONE = 0 ]; then
    if [ $((TRIED + 1)) -ge $ATTEMPTS_MAX ]; then
        last_boot "failed: boot start paused after $((TRIED + 1)) failed starts"
        trigger_remove
    else last_boot "failed after $t s"; fi
fi
rm -f $S/ui.pid
reap_console_apps
sleep 3
# only now: goggles that are being switched off end the UI too, and are off by this time
[ $STOPPED = 1 ] || record_crash "$WHY"
if ! pidof dji_glasses >/dev/null; then
    log "no UI running, restoring stock"
    setprop dji.glasses_service 1
fi
exit 0
