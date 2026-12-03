"""Add the pinned simulation battery to the existing X3 world."""
from pathlib import Path
import xml.etree.ElementTree as ET

root = Path("/tmp/flight-probe")
tree = ET.parse(root / "probe.sdf")
model = tree.getroot().find("./world/include")
battery = ET.SubElement(model, "plugin", {
    "filename": "gz-sim-linearbatteryplugin-system",
    "name": "gz::sim::systems::LinearBatteryPlugin",
})
for name, value in {
    "battery_name": "fleet_battery",
    "voltage": "12.6",
    "open_circuit_voltage_constant_coef": "12.6",
    "initial_charge": "0.8",
    "capacity": "1.0",
    "resistance": "0.07",
    "smooth_current_tau": "1.0",
    "power_load": "12.6",
    "start_on_motion": "true",
    "fix_issue_225": "true",
}.items():
    ET.SubElement(battery, name).text = value
tree.write(root / "battery.sdf", encoding="unicode")

ET.SubElement(model, "plugin", {
    "filename": "/opt/flight-contact/build/libfleet_contact_monitor.so",
    "name": "fleet::ContactMonitor",
})
tree.write(root / "action.sdf", encoding="unicode")
