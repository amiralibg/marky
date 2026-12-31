import type { FeatureId } from "./featureData";
import GraphField from "./GraphField";
import SectionHead from "./SectionHead";
import StickyNote from "./StickyNote";

type Props = {
  active: FeatureId | null;
  onSelect: (id: FeatureId) => void;
};

export default function GraphSection({ active, onSelect }: Props) {
  return (
    <section id="graph" className="section-x relative scroll-mt-16 py-20 md:py-28">
      <StickyNote
        className="note-graph"
        paper="yellow"
        tilt={5}
        notes={["Turn the sound on, then sweep across the lines."]}
      />
      <SectionHead title="See the vault as a graph.">
        Every wiki link you write becomes an edge. Pull a note and its neighbours follow, click one
        to open it, or export the whole map as an image. It comes into its own once a vault has a
        few hundred notes in it.
      </SectionHead>
      <div className="mt-10 md:mt-14">
        <GraphField active={active} onSelect={onSelect} />
      </div>
    </section>
  );
}
