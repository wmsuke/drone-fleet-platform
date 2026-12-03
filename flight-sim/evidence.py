"""Collect reproducible 100 ms slots and independent 20 ms contact windows."""

from collections import deque
from datetime import datetime, timezone
import json
import math
import time

from std_msgs.msg import String

from observations import stamp_ns


SLOT_NS = 100_000_000
CONTACT_NS = 20_000_000
SLOTS = 10


def scaled(value, factor, axes="xyz"):
    return {axis: round(getattr(value, axis) * factor) for axis in axes}


class Evidence:
    def __init__(self, state, world_id, publisher):
        self.state = state
        self.world_id = world_id
        self.publisher = publisher
        self.first_slot = (state.clock_ns // 1_000_000_000 + 1) * SLOTS
        self.slots = {}
        self.contacts = deque(maxlen=150)
        self.clock_epoch = 0

    def observe(self, observation, received_at):
        stamp = stamp_ns(observation.header.stamp)
        sequence = stamp // SLOT_NS
        if not self.first_slot <= sequence < self.first_slot + 2 * SLOTS:
            return
        state = self.state
        mode = state.vehicle.status if state.armed else "UNKNOWN"
        battery = state.battery_percentage
        twist = observation.twist.twist
        self.slots.setdefault(sequence, {
            "sourceSequence": sequence,
            "sourceNs": stamp,
            "observedAt": received_at,
            "goalId": str(state.active or state.last_terminal)
            if state.active or state.last_terminal else None,
            "poseMm": scaled(observation.pose.pose.position, 1000),
            "orientationMillionths": scaled(observation.pose.pose.orientation, 1_000_000, "xyzw"),
            "linearMmPerSecond": scaled(twist.linear, 1000),
            "angularMilliRadPerSecond": scaled(twist.angular, 1000),
            "speedMmPerSecond": math.ceil(math.hypot(twist.linear.x, twist.linear.y,
                                                    twist.linear.z) * 1000),
            "yawRateMilliRadPerSecond": math.ceil(abs(twist.angular.z) * 1000),
            "batteryBasisPoints": round(battery * 10000)
            if math.isfinite(battery) and time.monotonic() - state.battery_at < 3 else None,
            "mode": mode,
            "constraint": state.check(),
        })

    def contact(self, stamp, contact):
        self.contacts.append((stamp, contact))

    def coverage(self, contacts, begin, end):
        stamps = range(begin + CONTACT_NS, end + 1, CONTACT_NS)
        if any(contacts.get(stamp) for stamp in stamps):
            return "CONTACT"
        if all(stamp in contacts for stamp in stamps):
            return "CLEAR"
        return "UNKNOWN"

    def flush(self, clock_ns):
        end = (self.first_slot + SLOTS) * SLOT_NS
        if clock_ns < end + SLOT_NS:
            return
        self.publish_window(end)

    def seal(self):
        self.publish_window((self.first_slot + SLOTS) * SLOT_NS, incomplete=True)

    def publish_window(self, end, incomplete=False):
        contacts = dict(self.contacts)
        samples = []
        for sequence in range(self.first_slot, self.first_slot + SLOTS):
            sample = self.slots.pop(sequence, None)
            if sample:
                begin = sequence * SLOT_NS
                samples.append({**sample, "contact":
                                self.coverage(contacts, begin, begin + SLOT_NS)})
        batch = {
            "worldInstanceId": self.world_id,
            "clockEpoch": self.clock_epoch,
            "fromSequence": self.first_slot,
            "expectedSamples": SLOTS,
            "missingSamples": SLOTS - len(samples),
            "contactThroughNs": self.contacts[-1][0] if self.contacts else None,
            "contactCoverage": self.coverage(contacts, end - SLOTS * SLOT_NS, end),
            "poseFrame": self.state.frame,
            "velocityFrame": self.state.frame.removesuffix("/map") + "/base_link",
            "samples": samples,
        }
        if incomplete and batch["contactCoverage"] == "CLEAR":
            batch["contactCoverage"] = "UNKNOWN"
        self.first_slot += SLOTS
        value = {"adapterConfigurationId": self.state.config.digest,
                 "timestamp": utc_text(), "batch": batch}
        self.publisher.publish(String(data=json.dumps(value, separators=(",", ":"), allow_nan=False)))


def utc_text():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
