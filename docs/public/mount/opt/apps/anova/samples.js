// ANOVA app (opt/apps/anova): sample data sets, one per design, from R's datasets package and
// R's own examples. Each is CSV text, opened like a pasted file.
const SAMPLES = [
  {
    id: 'plantgrowth', name: 'PlantGrowth', file: 'PlantGrowth.csv', design: 'one-way',
    description: 'Dried weight of plants under a control and two treatments (30 plants).',
    setup: { design: 'one-way', layout: 'long', dv: 'weight', factor: 'group' },
    source: { author: 'Dobson, A. J.', year: '1983', title: 'PlantGrowth: Results from an experiment on plant growth', origin: 'An introduction to statistical modelling, Chapman and Hall; R datasets package' },
    csv: "weight,group\n4.17,ctrl\n5.58,ctrl\n5.18,ctrl\n6.11,ctrl\n4.50,ctrl\n4.61,ctrl\n5.17,ctrl\n4.53,ctrl\n5.33,ctrl\n5.14,ctrl\n4.81,trt1\n4.17,trt1\n4.41,trt1\n3.59,trt1\n5.87,trt1\n3.83,trt1\n6.03,trt1\n4.89,trt1\n4.32,trt1\n4.69,trt1\n6.31,trt2\n5.12,trt2\n5.54,trt2\n5.50,trt2\n5.37,trt2\n5.29,trt2\n4.92,trt2\n6.15,trt2\n5.80,trt2\n5.26,trt2\n",
  },
  {
    id: 'toothgrowth', name: 'ToothGrowth', file: 'ToothGrowth.csv', design: 'two-way',
    description: 'Tooth length of 60 guinea pigs by vitamin C dose (0.5, 1, 2 mg/day) and supplement (orange juice or ascorbic acid).',
    setup: { design: 'two-way', layout: 'long', dv: 'len', factor: 'supp', factorB: 'dose' },
    source: { author: 'Crampton, E. W.', year: '1947', title: 'ToothGrowth: The effect of vitamin C on tooth growth in guinea pigs', origin: 'The Journal of Nutrition, 33(5), 491–504; R datasets package' },
    csv: "len,supp,dose\n4.2,VC,0.5\n11.5,VC,0.5\n7.3,VC,0.5\n5.8,VC,0.5\n6.4,VC,0.5\n10,VC,0.5\n11.2,VC,0.5\n11.2,VC,0.5\n5.2,VC,0.5\n7,VC,0.5\n16.5,VC,1\n16.5,VC,1\n15.2,VC,1\n17.3,VC,1\n22.5,VC,1\n17.3,VC,1\n13.6,VC,1\n14.5,VC,1\n18.8,VC,1\n15.5,VC,1\n23.6,VC,2\n18.5,VC,2\n33.9,VC,2\n25.5,VC,2\n26.4,VC,2\n32.5,VC,2\n26.7,VC,2\n21.5,VC,2\n23.3,VC,2\n29.5,VC,2\n15.2,OJ,0.5\n21.5,OJ,0.5\n17.6,OJ,0.5\n9.7,OJ,0.5\n14.5,OJ,0.5\n10,OJ,0.5\n8.2,OJ,0.5\n9.4,OJ,0.5\n16.5,OJ,0.5\n9.7,OJ,0.5\n19.7,OJ,1\n23.3,OJ,1\n23.6,OJ,1\n26.4,OJ,1\n20,OJ,1\n25.2,OJ,1\n25.8,OJ,1\n21.2,OJ,1\n14.5,OJ,1\n27.3,OJ,1\n25.5,OJ,2\n26.4,OJ,2\n22.4,OJ,2\n24.5,OJ,2\n24.8,OJ,2\n30.9,OJ,2\n26.4,OJ,2\n27.3,OJ,2\n29.4,OJ,2\n23,OJ,2\n",
  },
  {
    id: 'roundingtimes', name: 'Rounding first base', file: 'RoundingTimes.csv', design: 'repeated',
    description: 'Time (s) for 22 players to round first base with three methods (each player tried all three).',
    setup: { design: 'repeated', layout: 'wide', columns: ['Round Out', 'Narrow Angle', 'Wide Angle'], subject: 'player', within: 'Method', dvLabel: 'Time (s)' },
    source: { author: 'Hollander, M., & Wolfe, D. A.', year: '1973', title: 'Rounding first base: Times for three methods', origin: 'Nonparametric statistical methods, Wiley, p. 140; the example of R\u2019s friedman.test' },
    csv: "player,Round Out,Narrow Angle,Wide Angle\n1,5.40,5.50,5.55\n2,5.85,5.70,5.75\n3,5.20,5.60,5.50\n4,5.55,5.50,5.40\n5,5.90,5.85,5.70\n6,5.45,5.55,5.60\n7,5.40,5.40,5.35\n8,5.45,5.50,5.35\n9,5.25,5.15,5.00\n10,5.85,5.80,5.70\n11,5.25,5.20,5.10\n12,5.65,5.55,5.45\n13,5.60,5.35,5.45\n14,5.05,5.00,4.95\n15,5.50,5.50,5.40\n16,5.45,5.55,5.50\n17,5.55,5.55,5.35\n18,5.45,5.50,5.55\n19,5.50,5.45,5.25\n20,5.65,5.60,5.40\n21,5.70,5.65,5.55\n22,6.30,6.30,6.25\n",
  },
];

Object.assign(exports, { SAMPLES });
