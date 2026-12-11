"""Writes public/facade-fins.ifc: a 120 m wall with rows of thin facade fins (IfcPlate) in front of it,
one row per storey, and a railing of thin bars (IfcMember) in front of the fins.

Run: tools/.venv/bin/python tools/make_ifc.py
"""

from pathlib import Path

import numpy as np
import ifcopenshell
import ifcopenshell.api.aggregate
import ifcopenshell.api.context
import ifcopenshell.api.geometry
import ifcopenshell.api.root
import ifcopenshell.api.spatial
import ifcopenshell.api.style
import ifcopenshell.api.type
import ifcopenshell.api.unit

WALL_LENGTH = 120.0
WALL_THICKNESS = 0.3
STOREYS = 3
STOREY_HEIGHT = 3.2

FIN_THICKNESS = 0.02  # along the wall
FIN_DEPTH = 0.4  # away from the wall
FIN_HEIGHT = 3.0
FIN_SPACING = 0.5
FIN_GAP = 0.2  # between the wall's front face and the fins

BAR_DIAMETER = 0.03
BAR_HEIGHT = 1.0
BAR_SPACING = 0.25
RAILING_OFFSET = 1.5  # in front of the wall's front face

OUT = Path(__file__).resolve().parent.parent / "public" / "facade-fins.ifc"



def translation(x, y, z):
    m = np.eye(4)
    m[:3, 3] = (x, y, z)
    return m


f = ifcopenshell.file(schema="IFC4")
project = ifcopenshell.api.root.create_entity(f, ifc_class="IfcProject", name="LOD plates repro")
# Metres, so the values written by hand (the post profile, the storey elevations) are in the file's units
ifcopenshell.api.unit.assign_unit(
    f, units=[ifcopenshell.api.unit.add_si_unit(f, unit_type=unit) for unit in ("LENGTHUNIT", "AREAUNIT", "VOLUMEUNIT")]
)
model = ifcopenshell.api.context.add_context(f, context_type="Model")
body = ifcopenshell.api.context.add_context(f, context_type="Model", context_identifier="Body", target_view="MODEL_VIEW", parent=model)

site = ifcopenshell.api.root.create_entity(f, ifc_class="IfcSite", name="Site")
building = ifcopenshell.api.root.create_entity(f, ifc_class="IfcBuilding", name="Building")
ifcopenshell.api.aggregate.assign_object(f, relating_object=project, products=[site])
ifcopenshell.api.aggregate.assign_object(f, relating_object=site, products=[building])
storeys = []
for i in range(STOREYS):
    storey = ifcopenshell.api.root.create_entity(f, ifc_class="IfcBuildingStorey", name=f"Level {i}")
    storey.Elevation = i * STOREY_HEIGHT
    # Every placement in this file is absolute: the storeys sit at the origin, their elements carry the height
    ifcopenshell.api.geometry.edit_object_placement(f, product=storey, matrix=translation(0, 0, 0))
    ifcopenshell.api.aggregate.assign_object(f, relating_object=building, products=[storey])
    storeys.append(storey)


def surface_style(name, rgb):
    style = ifcopenshell.api.style.add_style(f, name=name)
    r, g, b = rgb
    ifcopenshell.api.style.add_surface_style(
        f, style=style, ifc_class="IfcSurfaceStyleShading", attributes={"SurfaceColour": {"Name": None, "Red": r, "Green": g, "Blue": b}}
    )
    return style


def styled(representation, style):
    ifcopenshell.api.style.assign_representation_styles(f, shape_representation=representation, styles=[style])
    return representation


wall_style = surface_style("Wall grey", (0.72, 0.72, 0.70))
fin_style = surface_style("Fin orange", (0.93, 0.45, 0.10))
bar_style = surface_style("Bar blue", (0.15, 0.35, 0.85))

# The wall: front face at y = 0, back at y = WALL_THICKNESS
wall = ifcopenshell.api.root.create_entity(f, ifc_class="IfcWall", name="Wall")
ifcopenshell.api.geometry.edit_object_placement(f, product=wall, matrix=translation(0, 0, 0))
wall_body = ifcopenshell.api.geometry.add_wall_representation(f, context=body, length=WALL_LENGTH, height=STOREYS * STOREY_HEIGHT, thickness=WALL_THICKNESS)
ifcopenshell.api.geometry.assign_representation(f, product=wall, representation=styled(wall_body, wall_style))
ifcopenshell.api.spatial.assign_container(f, relating_structure=storeys[0], products=[wall])

# One fin type, mapped into every fin: a box FIN_THICKNESS along x, FIN_DEPTH along y, FIN_HEIGHT along z
fin_type = ifcopenshell.api.root.create_entity(f, ifc_class="IfcPlateType", name="Fin 20x400x3000", predefined_type="SHEET")
fin_body = ifcopenshell.api.geometry.add_wall_representation(f, context=body, length=FIN_THICKNESS, height=FIN_HEIGHT, thickness=FIN_DEPTH)
ifcopenshell.api.geometry.assign_representation(f, product=fin_type, representation=styled(fin_body, fin_style))

fin_count = int(WALL_LENGTH / FIN_SPACING)
for level, storey in enumerate(storeys):
    fins = []
    for i in range(fin_count):
        fin = ifcopenshell.api.root.create_entity(f, ifc_class="IfcPlate", name=f"Fin {level}.{i:03d}", predefined_type="SHEET")
        x = (i + 0.5) * FIN_SPACING - FIN_THICKNESS / 2
        y = -FIN_GAP - FIN_DEPTH
        z = level * STOREY_HEIGHT + 0.1
        ifcopenshell.api.geometry.edit_object_placement(f, product=fin, matrix=translation(x, y, z))
        fins.append(fin)
    ifcopenshell.api.type.assign_type(f, related_objects=fins, relating_type=fin_type)
    ifcopenshell.api.spatial.assign_container(f, relating_structure=storey, products=fins)

# The railing: round posts and a square handrail, all bars thin in two dimensions
post_type = ifcopenshell.api.root.create_entity(f, ifc_class="IfcMemberType", name="Post D30", predefined_type="POST")
post_profile = f.create_entity("IfcCircleProfileDef", ProfileType="AREA", Radius=BAR_DIAMETER / 2)
post_body = ifcopenshell.api.geometry.add_profile_representation(f, context=body, profile=post_profile, depth=BAR_HEIGHT)
ifcopenshell.api.geometry.assign_representation(f, product=post_type, representation=styled(post_body, bar_style))

posts = []
for i in range(int(WALL_LENGTH / BAR_SPACING) + 1):
    post = ifcopenshell.api.root.create_entity(f, ifc_class="IfcMember", name=f"Post {i:03d}", predefined_type="POST")
    ifcopenshell.api.geometry.edit_object_placement(f, product=post, matrix=translation(i * BAR_SPACING, -RAILING_OFFSET, 0))
    posts.append(post)
ifcopenshell.api.type.assign_type(f, related_objects=posts, relating_type=post_type)

handrail = ifcopenshell.api.root.create_entity(f, ifc_class="IfcMember", name="Handrail", predefined_type="MEMBER")
ifcopenshell.api.geometry.edit_object_placement(f, product=handrail, matrix=translation(0, -RAILING_OFFSET - 0.02, BAR_HEIGHT))
handrail_body = ifcopenshell.api.geometry.add_wall_representation(f, context=body, length=WALL_LENGTH, height=0.04, thickness=0.04)
ifcopenshell.api.geometry.assign_representation(f, product=handrail, representation=styled(handrail_body, bar_style))
ifcopenshell.api.spatial.assign_container(f, relating_structure=storeys[0], products=[*posts, handrail])

OUT.parent.mkdir(parents=True, exist_ok=True)
f.write(str(OUT))
print(f"{OUT.name}: {OUT.stat().st_size // 1024} KiB, {fin_count * STOREYS} fins, {len(posts)} posts")
